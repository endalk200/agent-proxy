// Requests as the clients send them, cut down to what matters here: captured
// from Claude Code 2.1.358, Codex 0.180 and opencode 2.6.7 on 2026-12-29.
// Each builder takes the part of a conversation a test is about.

/** A request a client sends to the proxy, without the proxy key. */
export interface ClientRequest {
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

type Block = Readonly<Record<string, unknown>>
export type Message = Block

// ------------------------------------------------------------- Claude Code

const text = (value: string): Block => ({ type: "text", text: value })

export const user = (...content: ReadonlyArray<string | Block>): Message => ({
  role: "user",
  content: content.map((block) => (typeof block === "string" ? text(block) : block)),
})

export const assistant = (...content: ReadonlyArray<string | Block>): Message => ({
  ...user(...content),
  role: "assistant",
})

/** The system message in which Claude Code describes where it runs. */
export const environment = (folder: string): Message => ({
  role: "system",
  content: [
    text(
      `# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${folder}\n - Is a git repository: true\n - Platform: darwin\n - Shell: bash`,
    ),
  ],
})

/** What Claude Code adds when its working directory changes. */
export const movedTo = (folder: string, from: string): Message => ({
  role: "system",
  content: `# Environment update\n - Primary working directory: ${folder} (was ${from})`,
})

/** What Claude Code sends when the owner types `/<skill>`: the command, then the skill's text. */
export const typedSkill = (skill: string, args = ""): ReadonlyArray<string> => [
  `<command-message>${skill}</command-message>\n<command-name>/${skill}</command-name>\n<command-args>${args}</command-args>\n`,
  skillText(skill),
]

export const skillText = (skill: string) =>
  `Base directory for this skill: /home/me/.claude/skills/${skill}\n\nFollow these steps.\n`

export const skillCall = (id: string, skill: string): Block => ({
  type: "tool_use",
  id,
  name: "Skill",
  input: { skill },
})

export const toolResult = (id: string, content: string, failed = false): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(failed ? { is_error: true } : {}),
})

/** The message that stands for the conversation before a compaction. */
export const compacted = (summary: string) =>
  `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n${summary}`

/** What a `/compact` the owner typed leaves in the conversation. */
export const compactCommand =
  "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>\n"

export const claudeCode = (request: {
  readonly session?: string
  readonly agent?: string
  readonly effort?: unknown
  readonly model?: string
  readonly system?: string
  readonly messages: ReadonlyArray<Message>
}): ClientRequest => ({
  path: "/v1/messages?beta=true",
  headers: {
    "user-agent": "claude-cli/2.1.358 (external, cli)",
    ...(request.session === undefined ? {} : { "x-claude-code-session-id": request.session }),
    ...(request.agent === undefined ? {} : { "x-claude-code-agent-id": request.agent }),
  },
  body: {
    model: request.model ?? "claude-opus-5-5",
    max_tokens: 128_000,
    system: [text(request.system ?? "You are an agent working with the user.")],
    ...(request.effort === undefined ? {} : { output_config: { effort: request.effort } }),
    messages: request.messages,
    stream: true,
  },
})

// -------------------------------------------------------------------- Codex

const codexMessage = (role: string, value: string, id?: string): Block => ({
  type: "message",
  role,
  ...(id === undefined ? {} : { id }),
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text: value }],
})

export const codexUser = (value: string, id?: string) => codexMessage("user", value, id)
export const codexDeveloper = (value: string) => codexMessage("developer", value)
export const codexAssistant = (value: string) => codexMessage("assistant", value)

/** Where Codex says it runs, as the first message of a session. */
export const codexEnvironment = (folder: string) =>
  codexUser(
    `<environment_context>\n  <cwd>${folder}</cwd>\n  <shell>zsh</shell>\n</environment_context>`,
  )

/** What Codex sends when the owner types `$<skill>`. */
export const codexTypedSkill = (skill: string, id?: string) =>
  codexUser(
    `<skill>\n<name>${skill}</name>\n<path>/home/me/.agents/skills/${skill}/SKILL.md</path>\nFollow these steps.\n</skill>`,
    id,
  )

/** The skills Codex offers its model, in `roots` named r0, r1 and on. */
export const codexSkillList = (
  roots: ReadonlyArray<string>,
  skills: ReadonlyArray<readonly [skill: string, root: number]>,
) =>
  codexDeveloper(
    [
      "<skills_instructions>",
      "## Skills",
      "### Skill roots",
      ...roots.map((root, i) => `- \`r${i}\` = \`${root}\``),
      "### Available skills",
      ...skills.map(([skill, root]) => `- ${skill}: (file: r${root}/${skill}/SKILL.md)`),
      "</skills_instructions>",
    ].join("\n"),
  )

/** Codex's one tool runs JavaScript, which runs `cmd` in a shell. */
export const codexExec = (id: string, cmd: string): Block => ({
  type: "custom_tool_call",
  call_id: id,
  name: "exec",
  input: `const r = await tools.exec_command({cmd:${JSON.stringify(cmd)}}); text(r.output)\n`,
})

export const codexExecOutput = (id: string, output: string): Block => ({
  type: "custom_tool_call_output",
  call_id: id,
  output: [{ type: "input_text", text: output }],
})

interface Checkout {
  readonly root: string
  readonly origin?: string
}

const describeCheckouts = (checkouts: ReadonlyArray<Checkout>) =>
  checkouts.length === 0
    ? {}
    : {
        workspaces: Object.fromEntries(
          checkouts.map(({ root, origin }) => [
            root,
            {
              ...(origin === undefined ? {} : { associated_remote_urls: { origin } }),
              has_changes: false,
            },
          ]),
        ),
      }

export const codex = (request: {
  readonly session?: string
  /** `/root`, the main agent, unless given. */
  readonly agent?: string
  readonly effort?: string
  /** The checkout Codex describes, and its remote; none outside git. */
  readonly checkout?: Checkout
  /** Every checkout it describes, when that is more than one. */
  readonly checkouts?: ReadonlyArray<Checkout>
  readonly input: ReadonlyArray<Block>
}): ClientRequest => ({
  path: "/backend-api/codex/responses",
  headers: {
    "user-agent": "codex_exec/0.180.0 (Mac OS 27.3.1; arm64)",
    ...(request.session === undefined ? {} : { "session-id": request.session }),
    "x-codex-turn-metadata": JSON.stringify({
      session_id: request.session,
      agent_name: request.agent ?? "/root",
      ...describeCheckouts(
        request.checkouts ?? (request.checkout === undefined ? [] : [request.checkout]),
      ),
    }),
  },
  body: {
    model: "gpt-5.4",
    ...(request.effort === undefined ? {} : { reasoning: { effort: request.effort } }),
    input: request.input,
    stream: true,
  },
})

/** opencode on a Codex model: its own headers, and its folder in its instructions. */
export const opencodeCodex = (request: {
  readonly session: string
  readonly parent?: string
  readonly folder: string
  readonly input: ReadonlyArray<Block>
}): ClientRequest => ({
  path: "/backend-api/codex/responses",
  headers: {
    "user-agent": "opencode/latest/2.6.7/cli",
    "x-opencode-session-id": request.session,
    ...(request.parent === undefined ? {} : { "x-opencode-parent-session-id": request.parent }),
  },
  body: {
    model: "gpt-5.4",
    prompt_cache_key: request.parent ?? request.session,
    input: [
      {
        type: "message",
        role: "developer",
        content: `You are an AI agent running in OpenCode.\n<env>\n  Working directory: ${request.folder}\n  Is directory a git repo: yes\n</env>`,
      },
      ...request.input,
    ],
    stream: true,
  },
})
