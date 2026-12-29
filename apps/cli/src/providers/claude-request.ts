import type { AgentKind, RequestDetails, SkillLoad } from "../usage/usage.ts"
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
import { asObject, type Json, type RequestContent } from "./upstream.ts"

/**
 * What a Claude Code request says about itself, as captured from Claude Code
 * 2.1.358. opencode's Claude Agent runs Claude Code, so it says the same.
 */

/** The session Claude Code (and opencode's Claude Agent, which runs it) names; subagents carry their parent's (spike #6). */
const SESSION_HEADER = "x-claude-code-session-id"
/** Sent by subagents only, naming the subagent. */
const AGENT_HEADER = "x-claude-code-agent-id"

export const claudeSession = ({ headers }: RequestContent): string | undefined =>
  headers[SESSION_HEADER]?.trim() || undefined

const agentOf = ({ headers }: RequestContent): AgentKind | undefined => {
  if (headers[AGENT_HEADER]?.trim()) return "subagent"
  return claudeSession({ headers, body: undefined }) === undefined ? undefined : "main"
}

const isRole = (role: string) => (message: Json) => message["role"] === role

/** The environment Claude Code describes, and what it adds when the working directory changes. */
const ENVIRONMENT = /^# Environment\n(?:(?!#).*\n)*?[ \t]*- Primary working directory: (.+)$/m
const MOVED =
  /^# Environment update\n(?:(?!#).*\n)*?[ \t]*- Primary working directory: .+ \(was (.+)\)$/m

/**
 * The folder the session started in, from the environment Claude Code
 * describes in the system prompt or in a system message; without one, as
 * after a compaction, the folder the first change of it says it left. The
 * user's own messages are not searched: they carry files, such as a
 * CLAUDE.md, that may quote the same words.
 */
const folderOf = (body: Json, messages: ReadonlyArray<unknown>): string | undefined => {
  const texts = [
    body["system"],
    ...messages
      .map((message) => asObject(message) ?? {})
      .filter(isRole("system"))
      .map((message) => message["content"]),
  ]
    .flatMap(textBlocks)
    .map(({ text }) => text)
  for (const pattern of [ENVIRONMENT, MOVED]) {
    for (const text of texts) {
      const path = folderPath(pattern.exec(text)?.[1])
      if (path !== undefined) return path
    }
  }
  return undefined
}

/** The skills the model chose: `Skill` tool calls in its last reply, once the client has run them. */
const chosenSkills = (
  reply: ReadonlyArray<{ readonly item: Json }>,
  added: ReadonlyArray<{ readonly item: Json }>,
): ReadonlyArray<SkillLoad> => {
  const loaded = new Set(
    added
      .flatMap(({ item }) => itemsOf(item["content"]))
      .map((block) => asObject(block) ?? {})
      .filter((block) => block["type"] === "tool_result" && block["is_error"] !== true)
      .map((block) => block["tool_use_id"]),
  )
  return reply
    .flatMap(({ item }) => itemsOf(item["content"]))
    .flatMap((block) => {
      const { type, name, id, input } = asObject(block) ?? {}
      if (type !== "tool_use" || name !== "Skill" || !loaded.has(id)) return []
      const skill = skillName(asObject(input)?.["skill"])
      return skill === undefined ? [] : [skillLoad(skill, ["claude", id])]
    })
}

/** How the message that stands for a compacted conversation starts. */
const COMPACTED = "This session is being continued from a previous conversation"
/** The command a typed skill, or a built-in command such as `/compact`, is sent as. */
const COMMAND = /^\s*<command-(?:name|message)>/
const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/
const SKILL_TEXT = "Base directory for this skill:"

/**
 * The skills the owner typed: the command, then the skill's text. A skill's
 * text without a command before it belongs to a skill the model chose.
 *
 * After a compaction, what the client kept from before follows its summary,
 * so a skill there was loaded already, and counted then. Only a compaction
 * the owner asked for has anything new after it: what follows its `/compact`.
 * Places in the conversation start over with each compaction, and are used
 * again after a rewind, so the summary and the command are part of what tells
 * one load from another.
 */
const typedSkills = (
  request: RequestContent,
  messages: ReadonlyArray<unknown>,
  added: ReadonlyArray<{ readonly item: Json; readonly index: number }>,
): ReadonlyArray<SkillLoad> => {
  const summary = messages
    .map((message) => asObject(message) ?? {})
    .filter(isRole("user"))
    .flatMap((message) => textBlocks(message["content"]))
    .findLast((block) => block.text.startsWith(COMPACTED))?.text
  const loads: Array<SkillLoad> = []
  let command:
    | { readonly skill: string | undefined; readonly identity: ReadonlyArray<unknown> }
    | undefined
  let kept = false
  for (const { item, index } of added.filter((message) => isRole("user")(message.item))) {
    for (const { text, index: block } of textBlocks(item["content"])) {
      if (text.startsWith(COMPACTED)) {
        kept = true
      } else if (COMMAND.test(text)) {
        const skill = skillName(COMMAND_NAME.exec(text)?.[1])
        if (skill === "compact") kept = false
        command = { skill, identity: [index, block, text] }
      } else if (text.startsWith(SKILL_TEXT)) {
        if (command?.skill !== undefined && !kept) {
          const { [AGENT_HEADER]: agent } = request.headers
          loads.push(
            skillLoad(command.skill, [
              "claude",
              claudeSession(request),
              agent,
              summary,
              ...command.identity,
            ]),
          )
        }
        command = undefined
      }
    }
  }
  return loads
}

export const claudeDetails = (request: RequestContent): RequestDetails =>
  readSafely(() => {
    const body = request.body ?? {}
    const messages = itemsOf(body["messages"])
    const { reply, added } = sinceLastReply(messages, isRole("assistant"))
    const path = folderOf(body, messages)
    return {
      effort: effortOf(body["output_config"]),
      agent: agentOf(request),
      folder: path === undefined ? undefined : { path },
      skillLoads: [...chosenSkills(reply, added), ...typedSkills(request, messages, added)],
    }
  })
