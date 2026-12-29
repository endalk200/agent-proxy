import type { AgentKind, RequestDetails, SentFolder, SkillLoad } from "../usage/usage.ts"
import {
  effortOf,
  folderPath,
  itemsOf,
  readSafely,
  sinceLastReply,
  skillLoad,
  skillName,
  textBlocks,
} from "./request-content.ts"
import { asObject, type Json, parseObject, type RequestContent } from "./upstream.ts"

/**
 * What a request for a Codex response says about itself, as captured from
 * Codex 0.180, which describes its turn in a header, and from opencode
 * 2.6.7, which describes it in headers of its own and its instructions.
 */

/**
 * The session a request belongs to: Codex's `session-id` header, else the
 * body's `prompt_cache_key`, which opencode sends without the header (spike
 * #6). Codex sends both, and they are equal. A subagent carries its parent's.
 */
export const codexSession = ({ headers, body }: RequestContent): string | undefined => {
  const header = headers["session-id"]?.trim()
  if (header) return header
  const key = body?.["prompt_cache_key"]
  return typeof key === "string" && key.trim() !== "" ? key : undefined
}

/** Codex's description of the turn a request is part of. */
const turnOf = ({ headers }: RequestContent): Json =>
  parseObject(headers["x-codex-turn-metadata"] ?? "") ?? {}

/** The path of Codex's main agent; a subagent's is under it, such as `/root/review`. */
const MAIN_AGENT = "/root"

const agentOf = (request: RequestContent): AgentKind | undefined => {
  const name = turnOf(request)["agent_name"]
  if (typeof name === "string" && name !== "") return name === MAIN_AGENT ? "main" : "subagent"
  if (request.headers["x-opencode-parent-session-id"]) return "subagent"
  return request.headers["x-opencode-session-id"] ? "main" : undefined
}

const isMessage = (role: string) => (item: Json) =>
  item["role"] === role && (item["type"] === undefined || item["type"] === "message")

const isInstructions = (item: Json) => isMessage("developer")(item) || isMessage("system")(item)

/** The first of `pattern`'s matches in the text blocks of the items `from` picks. */
const firstMatch = (
  input: ReadonlyArray<Json>,
  from: (item: Json) => boolean,
  pattern: RegExp,
): string | undefined => {
  for (const { text } of input.filter(from).flatMap((item) => textBlocks(item["content"]))) {
    const found = pattern.exec(text)?.[1]
    if (found !== undefined) return found
  }
  return undefined
}

const isInside = (folder: string, path: string) =>
  path === folder || path.startsWith(`${folder.replace(/\/$/, "")}/`)

/**
 * The folder the session works in: of the checkouts Codex describes, with
 * their remotes, the closest one around its working directory; outside them
 * all, as outside git, the working directory itself. opencode names only the
 * directory.
 */
const folderOf = (request: RequestContent, input: ReadonlyArray<Json>): SentFolder | undefined => {
  const cwd = folderPath(
    firstMatch(
      input,
      isMessage("user"),
      /^<environment_context>[\s\S]*?<cwd>([^<]+)<\/cwd>[\s\S]*<\/environment_context>\s*$/,
    ) ?? firstMatch(input, isInstructions, /<env>\s*\n\s*Working directory: (.+)/),
  )
  const checkouts = Object.entries(asObject(turnOf(request)["workspaces"]) ?? {}).flatMap(
    ([root, about]) => {
      const path = folderPath(root)
      const remote = asObject(asObject(about)?.["associated_remote_urls"])?.["origin"]
      return path === undefined
        ? []
        : [{ path, remote: typeof remote === "string" ? remote : undefined }]
    },
  )
  if (cwd === undefined) return checkouts[0]
  const around = checkouts
    .filter(({ path }) => isInside(path, cwd))
    .toSorted((a, b) => b.path.length - a.path.length)
  return around[0] ?? { path: cwd }
}

/**
 * True for what the model produced: its messages, reasoning and tool calls,
 * and a compaction, but not `compaction_trigger`, with which Codex asks for one.
 */
const isReply = (item: Json) => {
  const { type } = item
  return (
    isMessage("assistant")(item) ||
    type === "reasoning" ||
    (typeof type === "string" &&
      (type.endsWith("_call") || type.endsWith("compaction") || type === "compaction_summary"))
  )
}

/** A skill's text as Codex sends it: its name, where it is, then its instructions. */
const SKILL = /^<skill>\s*<name>([^<]*)<\/name>\s*<path>[^<]*<\/path>[\s\S]*<\/skill>\s*$/

/** The skills the owner typed, each sent as a message of its own that holds the skill's text. */
const typedSkills = (
  request: RequestContent,
  added: ReadonlyArray<{ readonly item: Json; readonly index: number }>,
): ReadonlyArray<SkillLoad> =>
  added
    .filter(({ item }) => isMessage("user")(item))
    .flatMap(({ item, index }) =>
      textBlocks(item["content"]).flatMap((block) => {
        const skill = skillName(SKILL.exec(block.text)?.[1])
        if (skill === undefined) return []
        // A subagent forked from its parent repeats the parent's messages under the same ids.
        const identity =
          typeof item["id"] === "string"
            ? [item["id"]]
            : [codexSession(request), turnOf(request)["agent_name"], index]
        return [skillLoad(skill, ["codex", ...identity, block.index])]
      }),
    )

/**
 * The skills Codex lists for the model, each with the ways a command may
 * write the path of its `SKILL.md`: in full, from the home folder, or from
 * the working directory. The list shortens paths with a table of roots.
 */
const listedSkills = (
  input: ReadonlyArray<Json>,
  folder: string | undefined,
): ReadonlyArray<{ readonly skill: string; readonly paths: ReadonlyArray<string> }> => {
  const list = input
    .filter(isInstructions)
    .flatMap((item) => textBlocks(item["content"]))
    .findLast((block) => block.text.startsWith("<skills_instructions>"))?.text
  if (list === undefined) return []
  const roots = new Map(
    [...list.matchAll(/^- `(\w+)` = `([^`]+)`$/gm)].map(([, name, path]) => [name, path]),
  )
  return [...list.matchAll(/^- (\S+): .*?\(file: ([^)]*\/SKILL\.md)\)$/gm)].flatMap(
    ([, name, file]) => {
      const skill = skillName(name)
      if (skill === undefined || file === undefined) return []
      const [root = "", ...rest] = file.split("/")
      const path = [roots.get(root) ?? root, ...rest].join("/")
      const home = /^\/(?:Users|home)\/[^/]+\//.exec(path)?.[0]
      return [
        {
          skill,
          paths: [
            path,
            ...(home === undefined
              ? []
              : [`~/${path.slice(home.length)}`, `$HOME/${path.slice(home.length)}`]),
            ...(folder !== undefined && path !== folder && isInside(folder, path)
              ? [path.slice(folder.length).replace(/^\//, "")]
              : []),
          ],
        },
      ]
    },
  )
}

/** Shell commands that print a file. */
const READS = /(?:^|[^\w./-])(?:cat|bat|sed|head|tail|less|more|nl|awk)\s/
/** Where one shell command ends and another starts, or its output goes to a file. */
const COMMAND_END = /[;&|\n>]/

/** True when a command in `call` prints the file at `path`: names it whole, not as part of a longer path. */
const reads = (call: string, path: string) => {
  for (let at = call.indexOf(path); at !== -1; at = call.indexOf(path, at + 1)) {
    // Far enough back for any command that starts just before its file.
    const before = call.slice(Math.max(0, at - 400), at)
    const after = call.slice(at + path.length, at + path.length + 2)
    const command = before.split(COMMAND_END).at(-1) ?? ""
    if (
      /(?:^|[^\w./~-]|(?:^|[^\w./~-])\.\/)$/.test(before) &&
      !/^(?:[\w/~-]|\.\w)/.test(after) &&
      READS.test(command) &&
      !/\bsed\s(?:.*\s)?-i/.test(command)
    ) {
      return true
    }
  }
  return false
}

/**
 * The skills the model chose, once the client has run its calls. opencode
 * has a tool for it. Codex has none: its model prints the skill's `SKILL.md`
 * with whatever command it likes, so this looks for a command that prints a
 * file it lists, and misses one written another way. Reading a file in parts
 * is one load: in Codex, a skill counts once in each turn of the owner's.
 */
const chosenSkills = (
  request: RequestContent,
  input: ReadonlyArray<Json>,
  reply: ReadonlyArray<{ readonly item: Json; readonly index: number }>,
  folder: string | undefined,
): ReadonlyArray<SkillLoad> => {
  const answered = new Set(
    input
      .filter(({ type }) => typeof type === "string" && type.endsWith("_call_output"))
      .map((item) => item["call_id"]),
  )
  const calls = reply.filter(
    ({ item }) =>
      typeof item["type"] === "string" &&
      item["type"].endsWith("_call") &&
      answered.has(item["call_id"]),
  )
  if (calls.length === 0) return []
  const listed = listedSkills(input, folder)
  const turn = input.findLastIndex(
    (item, index) => index < (calls[0]?.index ?? 0) && isMessage("user")(item),
  )
  const turnId = [codexSession(request), turnOf(request)["agent_name"], input[turn]?.["id"] ?? turn]
  return calls.flatMap(({ item }) => {
    if (item["type"] === "function_call" && item["name"] === "skill") {
      const asked = parseObject(String(item["arguments"])) ?? {}
      const skill = skillName(asked["id"] ?? asked["name"])
      return skill === undefined ? [] : [skillLoad(skill, ["codex", item["call_id"]])]
    }
    // JSON escapes quotes and line ends, which would hide where a path or a command starts.
    const call = [item["input"], item["arguments"], JSON.stringify(item["action"])]
      .filter((text) => typeof text === "string")
      .join("\n")
      .replaceAll(/\\[nr]/g, "\n")
      .replaceAll(/\\[t"']/g, " ")
    if (call.includes("*** Begin Patch")) return []
    return listed
      .filter(({ paths }) => paths.some((path) => reads(call, path)))
      .map(({ skill }) => skillLoad(skill, ["codex", ...turnId]))
  })
}

export const codexDetails = (request: RequestContent): RequestDetails =>
  readSafely(() => {
    const body = request.body ?? {}
    const input = itemsOf(body["input"])
    const items = input.map((item) => asObject(item) ?? {})
    const { reply, added } = sinceLastReply(input, isReply)
    const folder = folderOf(request, items)
    return {
      effort: effortOf(body["reasoning"]),
      agent: agentOf(request),
      folder,
      skillLoads: [
        ...chosenSkills(request, items, reply, folder?.path),
        ...typedSkills(request, added),
      ],
    }
  })
