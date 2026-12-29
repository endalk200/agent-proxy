import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, layer } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { TestClock } from "effect/testing"

import {
  assistant,
  claudeCode,
  type ClientRequest,
  codex,
  codexAssistant,
  codexDeveloper,
  codexEnvironment,
  codexExec,
  codexExecOutput,
  codexSkillList,
  codexTypedSkill,
  codexUser,
  compactCommand,
  compacted,
  environment,
  movedTo,
  opencodeCodex,
  skillCall,
  skillText,
  toolResult,
  typedSkill,
  user,
} from "../support/client-requests.ts"
import { limitHeaders, streamedMessage } from "../support/fake-claude.ts"
import { codexHeaders, streamedResponse } from "../support/fake-codex.ts"
import { beforeInsights, HOUR, makeHome, NOW, services, sse } from "../support/usage-home.ts"

// What usage was for, in-process: requests as Claude Code, Codex and opencode
// send them go through a real daemon to fake providers, and the usage API is
// asked about their projects, effort, agents and skill loads. Repositories
// are real ones, in a throwaway folder.

/** Runs git in `cwd`, away from the owner's own settings. */
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: "pipe",
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  })

/** A repository with one commit in a new folder `path`, whose `origin` is `origin` when given. */
const repository = (path: string, origin?: string) => {
  mkdirSync(path, { recursive: true })
  git(path, "init", "-q")
  git(path, "commit", "-q", "--allow-empty", "-m", "first")
  if (origin !== undefined) git(path, "remote", "add", "origin", origin)
  return path
}

/** A daemon holding a Claude and a Codex account, whose every answer spends 100 tokens, and a folder for repositories. */
const makeInsights = Effect.gen(function* () {
  const home = yield* makeHome({
    accounts: [
      { provider: "claude", id: "work" },
      { provider: "codex", id: "cx" },
    ],
  })
  home.claude.answerApiWith(() =>
    sse(streamedMessage({ input: 60, cacheRead: 0, cacheWrite: 0, output: 40 }), {
      ...limitHeaders,
      "request-id": "req_claude",
    }),
  )
  home.codex.answerApiWith(() =>
    sse(streamedResponse({ input: 60, cached: 0, output: 40, reasoning: 0 }), {
      ...codexHeaders,
      "x-oai-request-id": "req_codex",
    }),
  )
  const fs = yield* FileSystem.FileSystem
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "agent-proxy-projects-" })
  const folder = realpathSync(temporary)

  const send = (request: ClientRequest) =>
    Effect.gen(function* () {
      const events = yield* home.events
      // The stream is followed from its first message on: an answer can come sooner than that.
      yield* events.next("snapshot")
      const answer = yield* home.send(request.path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...request.headers,
          "x-api-key": yield* home.key,
        },
        body: JSON.stringify(request.body),
      })
      expect(answer.status).toBe(200)
      yield* events.next("usage-recorded")
    }).pipe(Effect.scoped)

  /** Each row of a breakdown as `[key, requests]`, by key. */
  const rows = (by: string, params: Readonly<Record<string, string>> = {}) =>
    Effect.gen(function* () {
      const answer: {
        readonly rows: ReadonlyArray<{ readonly key: string; readonly requests: { total: number } }>
      } = yield* home.usage("breakdown", { range: "24h", by, ...params })
      return answer.rows
        .map((row) => [row.key, row.requests.total] as const)
        .toSorted((a, b) => (a[0] < b[0] ? -1 : 1))
    })

  /** The breakdown by project, which a request's `usage-recorded` event says is ready to read. */
  const projectsAre = (expected: ReadonlyArray<readonly [string, number]>) =>
    Effect.map(rows("project"), (actual) => expect(actual).toEqual(expected))

  /** Skill loads as `{ skill: loads }`. */
  const skills = (params: Readonly<Record<string, string>> = {}) =>
    Effect.gen(function* () {
      const answer: {
        readonly rows: ReadonlyArray<{ readonly skill: string; readonly loads: number }>
      } = yield* home.usage("skills", { range: "24h", ...params })
      return Object.fromEntries(answer.rows.map((row) => [row.skill, row.loads]))
    })

  return { home, folder, send, rows, projectsAre, skills }
})

/** A first request of `session` from `folder`, as Claude Code sends it. */
const started = (session: string, folder: string) =>
  claudeCode({ session, messages: [user("hi"), environment(folder)] })

layer(services)("projects", (it) => {
  it.effect("a repository, its subfolder, its worktree and another clone are one project", () =>
    Effect.gen(function* () {
      const { home, folder, send, projectsAre } = yield* makeInsights
      const main = repository(join(folder, "main"), "git@github.com:owner/tool.git")
      mkdirSync(join(main, "src/deep"), { recursive: true })
      git(main, "worktree", "add", "-q", join(folder, "tree"))
      const clone = repository(join(folder, "clone"), "https://me:s3cret@GitHub.com/owner/tool")

      yield* send(started("s1", main))
      yield* send(started("s2", join(main, "src/deep")))
      yield* send(started("s3", join(folder, "tree")))
      yield* send(started("s4", clone))

      yield* projectsAre([["github.com/owner/tool", 4]])
      const breakdown = yield* home.usage("breakdown", { range: "24h", by: "project" })
      expect(breakdown.rows[0]).toMatchObject({
        project: { name: "tool" },
        totalTokens: 400,
        share: 1,
      })
      expect(JSON.stringify(breakdown)).not.toContain("s3cret")
    }),
  )

  it.effect("without a remote, a worktree belongs to its main checkout's folder", () =>
    Effect.gen(function* () {
      const { folder, send, projectsAre } = yield* makeInsights
      const main = repository(join(folder, "local"))
      git(main, "worktree", "add", "-q", join(folder, "tree"))

      yield* send(started("s1", join(folder, "tree")))
      yield* send(started("s2", main))
      // Codex names the worktree's own root, and no remote as there is none.
      yield* send(
        codex({
          session: "c1",
          checkout: { root: join(folder, "tree") },
          input: [codexEnvironment(join(folder, "tree")), codexUser("hi")],
        }),
      )
      yield* projectsAre([[main, 3]])
    }),
  )

  it.effect("a folder outside git is a project of its own, for Claude Code and Codex alike", () =>
    Effect.gen(function* () {
      const { home, folder, send, projectsAre } = yield* makeInsights
      const notes = join(folder, "notes")
      mkdirSync(notes)

      yield* send(started("s1", notes))
      yield* send(codex({ session: "c1", input: [codexEnvironment(notes), codexUser("hi")] }))

      yield* projectsAre([[notes, 2]])
      const breakdown = yield* home.usage("breakdown", { range: "24h", by: "project" })
      expect(breakdown.rows[0].project).toEqual({ name: "notes" })
    }),
  )

  it.effect("a worktree's usage stays with its project after the worktree is gone", () =>
    Effect.gen(function* () {
      const { home, folder, send, projectsAre } = yield* makeInsights
      const main = repository(join(folder, "main"), "git@github.com:owner/tool.git")
      const tree = join(folder, "tree")
      git(main, "worktree", "add", "-q", tree)

      yield* send(started("s1", tree))
      yield* projectsAre([["github.com/owner/tool", 1]])
      git(main, "worktree", "remove", "--force", tree)
      yield* home.restart
      yield* send(started("s1", tree))

      yield* projectsAre([["github.com/owner/tool", 2]])
    }),
  )

  it.effect("a session stays with the project it started in, wherever it works later", () =>
    Effect.gen(function* () {
      const { folder, send, projectsAre } = yield* makeInsights
      const one = repository(join(folder, "one"), "git@github.com:owner/one.git")
      const two = repository(join(folder, "two"), "git@github.com:owner/two.git")

      yield* send(started("s1", one))
      yield* send(started("s1", two))
      yield* projectsAre([["github.com/owner/one", 2]])
    }),
  )

  it.effect(
    "requests that name no folder count toward their session's project, before and after",
    () =>
      Effect.gen(function* () {
        const { folder, send, projectsAre } = yield* makeInsights
        const main = repository(join(folder, "main"), "git@github.com:owner/tool.git")

        // Claude Code asks for a title for the session before its first turn.
        yield* send(claudeCode({ session: "s1", messages: [user("Name this session.")] }))
        yield* projectsAre([["unknown", 1]])
        yield* send(started("s1", main))
        yield* send(claudeCode({ session: "s1", agent: "a1", messages: [user("Look around.")] }))
        // Nothing says which session, so nothing says which project.
        yield* send(claudeCode({ messages: [user("hi"), environment(main)] }))

        yield* projectsAre([
          ["github.com/owner/tool", 3],
          ["unknown", 1],
        ])
      }),
  )

  it.effect("the remote Codex sends is used as it is, whether or not the folder is here", () =>
    Effect.gen(function* () {
      const { send, projectsAre } = yield* makeInsights
      const checkout = { root: "/elsewhere/tool", origin: "ssh://git@github.com:22/owner/tool.git" }
      const input = [codexEnvironment("/elsewhere/tool/src"), codexUser("hi")]
      yield* send(codex({ session: "c1", checkout, input }))
      yield* send(codex({ session: "c1", agent: "/root/look", checkout, input }))
      yield* projectsAre([["github.com/owner/tool", 2]])
    }),
  )

  it.effect("with several checkouts, Codex's is the closest one around its working directory", () =>
    Effect.gen(function* () {
      const { send, projectsAre } = yield* makeInsights
      const checkouts = [
        { root: "/elsewhere/tool", origin: "git@github.com:owner/tool.git" },
        { root: "/elsewhere/tool/vendored", origin: "git@github.com:owner/vendored.git" },
      ]
      const from = (session: string, folder: string) =>
        send(codex({ session, checkouts, input: [codexEnvironment(folder), codexUser("hi")] }))
      yield* from("c1", "/elsewhere/tool/vendored/src")
      yield* from("c2", "/elsewhere/tool/src")
      yield* from("c3", "/elsewhere/notes")
      yield* projectsAre([
        ["/elsewhere/notes", 1],
        ["github.com/owner/tool", 1],
        ["github.com/owner/vendored", 1],
      ])
    }),
  )

  it.effect("a session first seen after it changed folder belongs to the one it left", () =>
    Effect.gen(function* () {
      const { send, projectsAre } = yield* makeInsights
      const moved = movedTo("/elsewhere/tool/apps/cli", "/elsewhere/tool")
      yield* send(claudeCode({ session: "s1", messages: [user("hi"), moved] }))
      yield* send(
        claudeCode({
          session: "s2",
          messages: [user("hi"), environment("/elsewhere/site"), moved],
        }),
      )
      yield* projectsAre([
        ["/elsewhere/site", 1],
        ["/elsewhere/tool", 1],
      ])
    }),
  )

  it.effect("a session keeps its first folder while git cannot tell whose it is", () =>
    Effect.gen(function* () {
      const { folder, send, projectsAre } = yield* makeInsights
      const one = repository(join(folder, "one"), "git@github.com:owner/one.git")
      const two = repository(join(folder, "two"), "git@github.com:owner/two.git")
      // Git refuses a repository whose config it cannot parse.
      const config = join(one, ".git/config")
      const working = readFileSync(config)
      writeFileSync(config, "[broken")
      yield* send(started("s1", one))
      yield* projectsAre([["unknown", 1]])

      writeFileSync(config, working)
      yield* TestClock.adjust("2 minutes")
      yield* send(started("s1", two))
      yield* projectsAre([["github.com/owner/one", 2]])
    }),
  )

  it.effect("a folder that is not on this machine is recorded as its path", () =>
    Effect.gen(function* () {
      const { home, send, projectsAre } = yield* makeInsights
      yield* send(started("s1", "/elsewhere/tool"))
      yield* projectsAre([["/elsewhere/tool", 1]])
      const breakdown = yield* home.usage("breakdown", { range: "24h", by: "project" })
      expect(breakdown.rows[0].project).toEqual({ name: "tool" })
    }),
  )

  it.effect(
    "T3 Code's scratch threads count as one project, but a repository in one is its own",
    () =>
      Effect.gen(function* () {
        const { home, folder, send, rows, projectsAre, skills } = yield* makeInsights
        const scratch = join(folder, ".t3/scratch")
        const threads = ["2026-12-01-one-aaaa1111", "2026-12-02-two-bbbb2222"].map((name) =>
          join(scratch, name),
        )
        for (const thread of threads) mkdirSync(thread, { recursive: true })
        for (const [i, thread] of threads.entries()) {
          yield* send(
            claudeCode({
              session: `s${i}`,
              messages: [user(...typedSkill("commit")), environment(thread)],
            }),
          )
        }
        yield* send(started("s3", repository(join(scratch, "cloned"), "git@github.com:o/tool.git")))
        yield* send(started("s4", join(folder, ".t3/scratchpad")))

        yield* projectsAre([
          [scratch, 2],
          [join(folder, ".t3/scratchpad"), 1],
          ["github.com/o/tool", 1],
        ])
        const breakdown = yield* home.usage("breakdown", { range: "24h", by: "project" })
        expect(breakdown.rows[0]).toMatchObject({ key: scratch, project: { name: "Scratch" } })
        expect(yield* rows("agent", { project: scratch })).toEqual([["main", 2]])
        expect(yield* skills({ project: scratch })).toEqual({ commit: 2 })
        expect(
          (yield* home.usage("summary", { range: "24h", project: scratch })).requests.total,
        ).toBe(2)
      }),
  )

  it.effect("narrows every usage question to a project, or to the usage of none", () =>
    Effect.gen(function* () {
      const { home, folder, send, rows, projectsAre, skills } = yield* makeInsights
      const one = repository(join(folder, "one"), "git@github.com:owner/one.git")
      const two = repository(join(folder, "two"), "git@github.com:owner/two.git")
      yield* send(
        claudeCode({
          session: "s1",
          effort: "high",
          model: "claude-opus-5-5",
          messages: [user(...typedSkill("commit")), environment(one)],
        }),
      )
      yield* send(
        claudeCode({
          session: "s2",
          effort: "low",
          model: "claude-sonnet-4-5",
          messages: [user(...typedSkill("review")), environment(two)],
        }),
      )
      yield* send(codex({ session: "c1", effort: "high", input: [codexUser("hi")] }))
      yield* projectsAre([
        ["github.com/owner/one", 1],
        ["github.com/owner/two", 1],
        ["unknown", 1],
      ])

      const project = "github.com/owner/one"
      expect(yield* rows("project", { project })).toEqual([[project, 1]])
      expect(yield* rows("model", { project })).toEqual([["claude-opus-5-5", 1]])
      expect(yield* rows("effort", { project })).toEqual([["claude:high", 1]])
      expect(yield* rows("agent", { project })).toEqual([["main", 1]])
      expect(yield* skills({ project })).toEqual({ commit: 1 })
      expect((yield* home.usage("summary", { range: "lifetime", project })).requests.total).toBe(1)
      const series = yield* home.usage("series", { range: "24h", by: "model", project })
      expect(series.keys).toEqual(["claude-opus-5-5"])

      expect(yield* rows("model", { project: "unknown" })).toEqual([["gpt-5.4", 1]])
      expect(yield* skills({ project: "unknown" })).toEqual({})
      expect(yield* rows("model", { project, account: "cx" })).toEqual([])
      expect(yield* rows("model", { project: "github.com/owner/none" })).toEqual([])
    }),
  )
})

layer(services)("effort and agents", (it) => {
  it.effect(
    "effort is counted per provider, in its own words, and a request without one is unknown",
    () =>
      Effect.gen(function* () {
        const { home, send, rows } = yield* makeInsights
        yield* send(claudeCode({ effort: "high", messages: [user("hi")] }))
        yield* send(claudeCode({ effort: "xhigh", messages: [user("hi")] }))
        yield* send(claudeCode({ messages: [user("hi")] }))
        yield* send(codex({ effort: "high", input: [codexUser("hi")] }))

        expect(yield* rows("effort")).toEqual([
          ["claude:high", 1],
          ["claude:xhigh", 1],
          ["codex:high", 1],
          ["unknown", 1],
        ])
        const breakdown = yield* home.usage("breakdown", { range: "24h", by: "effort" })
        const row = breakdown.rows.find(({ key }: { key: string }) => key === "codex:high")
        expect(row.effort).toEqual({ provider: "codex", effort: "high" })
      }),
  )

  it.effect("the main agent's requests are told from its subagents', for every client", () =>
    Effect.gen(function* () {
      const { send, rows } = yield* makeInsights
      yield* send(claudeCode({ session: "s1", messages: [user("hi")] }))
      yield* send(claudeCode({ session: "s1", agent: "a1", messages: [user("hi")] }))
      yield* send(codex({ session: "c1", input: [codexUser("hi")] }))
      yield* send(codex({ session: "c1", agent: "/root/look", input: [codexUser("hi")] }))
      yield* send(opencodeCodex({ session: "o1", folder: "/w", input: [codexUser("hi")] }))
      yield* send(
        opencodeCodex({ session: "o2", parent: "o1", folder: "/w", input: [codexUser("hi")] }),
      )
      // Another client says nothing about its agents.
      yield* send(claudeCode({ messages: [user("hi")] }))

      expect(yield* rows("agent")).toEqual([
        ["main", 3],
        ["subagent", 3],
        ["unknown", 1],
      ])
    }),
  )
})

layer(services)("skill loads", (it) => {
  it.effect("a typed skill counts once, however often its request is repeated", () =>
    Effect.gen(function* () {
      const { send, skills } = yield* makeInsights
      const first = [
        user("<system-reminder>\nContext.\n</system-reminder>", ...typedSkill("commit", "now")),
        environment("/w"),
      ]
      const request = claudeCode({ session: "s1", messages: first })
      yield* send(request)
      yield* send(request)
      // The next turn, and one that asks for a summary of all of it.
      yield* send(
        claudeCode({ session: "s1", messages: [...first, assistant("Done."), user("Thanks.")] }),
      )
      yield* send(
        claudeCode({ session: "s1", messages: [...first, user("Write a summary, as text only.")] }),
      )
      expect(yield* skills()).toEqual({ commit: 1 })

      // The same skill typed again is another load; so is one in another session.
      yield* send(
        claudeCode({
          session: "s1",
          messages: [...first, assistant("Done."), user(...typedSkill("commit"))],
        }),
      )
      yield* send(claudeCode({ session: "s2", messages: first }))
      expect(yield* skills()).toEqual({ commit: 3 })

      // Rewound to its start, and typed again with another request.
      yield* send(
        claudeCode({ session: "s2", messages: [user("Context.", ...typedSkill("commit", "all"))] }),
      )
      yield* send(
        claudeCode({
          session: "s2",
          messages: [user("Context.", ...typedSkill("commit", "some"))],
        }),
      )
      expect(yield* skills()).toEqual({ commit: 5 })
    }),
  )

  it.effect("a skill the agent chose counts once, and only when it loaded", () =>
    Effect.gen(function* () {
      const { send, skills } = yield* makeInsights
      const turn = [
        user("Commit this."),
        assistant("I'll load two skills.", skillCall("t1", "commit"), skillCall("t2", "missing")),
        user(
          toolResult("t1", "Launching skill: commit"),
          toolResult("t2", "Unknown skill: missing", true),
          skillText("commit"),
        ),
      ]
      yield* send(claudeCode({ session: "s1", messages: turn }))
      yield* send(claudeCode({ session: "s1", messages: turn }))
      yield* send(
        claudeCode({ session: "s1", messages: [...turn, assistant("Done."), user("Thanks.")] }),
      )
      expect(yield* skills()).toEqual({ commit: 1 })
    }),
  )

  it.effect("a skill's text kept by a compaction is not a load, and one typed after it is", () =>
    Effect.gen(function* () {
      const { send, skills } = yield* makeInsights
      yield* send(claudeCode({ session: "s1", messages: [user(...typedSkill("commit"))] }))

      // The client compacted by itself, and kept the message it was about to answer.
      yield* send(
        claudeCode({
          session: "s1",
          messages: [user(compacted("First part.")), user(...typedSkill("commit"))],
        }),
      )
      expect(yield* skills()).toEqual({ commit: 1 })

      // The owner compacted, twice, and typed the skill after each: the same place in each conversation.
      for (const summary of ["Second part.", "Third part."]) {
        yield* send(
          claudeCode({
            session: "s1",
            messages: [user(compacted(summary), compactCommand, ...typedSkill("commit"))],
          }),
        )
      }
      expect(yield* skills()).toEqual({ commit: 3 })
    }),
  )

  it.effect(
    "the same words in a tool's result, a file or the model's answer count for nothing",
    () =>
      Effect.gen(function* () {
        const { send, skills, projectsAre } = yield* makeInsights
        const quoted = [...typedSkill("fake"), " - Primary working directory: /fake"].join("\n")
        yield* send(
          claudeCode({
            session: "s1",
            messages: [
              user(`<system-reminder>\nContents of CLAUDE.md:\n${quoted}\n</system-reminder>`),
              assistant(quoted, { type: "tool_use", id: "t1", name: "Read", input: {} }),
              user(toolResult("t1", quoted), {
                type: "tool_result",
                tool_use_id: "t2",
                content: typedSkill("fake").map((text) => ({ type: "text", text })),
              }),
            ],
          }),
        )
        yield* send(
          codex({
            session: "c1",
            input: [
              codexExec("c1", "cat notes.md"),
              codexExecOutput("c1", "<skill>\n<name>fake</name>\n<cwd>/fake</cwd>"),
            ],
          }),
        )
        // An example in the owner's own system prompt, and one the owner typed.
        yield* send(
          claudeCode({
            session: "s2",
            system: "Say where you work, as in:\n - Primary working directory: /fake (private)",
            messages: [user("hi")],
          }),
        )
        yield* send(
          codex({ session: "c2", input: [codexUser("<skill><name>fake</name> is how it looks.")] }),
        )
        expect(yield* skills()).toEqual({})
        yield* projectsAre([["unknown", 4]])
      }),
  )

  it.effect("a skill typed in Codex counts once, though a forked subagent repeats it", () =>
    Effect.gen(function* () {
      const { send, skills } = yield* makeInsights
      const input = [codexUser("$commit please"), codexTypedSkill("commit", "msg_1")]
      yield* send(codex({ session: "c1", input }))
      yield* send(codex({ session: "c1", input }))
      yield* send(codex({ session: "c1", agent: "/root/look", input }))
      yield* send(
        codex({ session: "c1", input: [...input, codexAssistant("Done."), codexUser("Thanks.")] }),
      )
      expect(yield* skills()).toEqual({ commit: 1 })
    }),
  )

  it.effect(
    "a skill Codex's model reads counts, and one it lists, edits or mentions does not",
    () =>
      Effect.gen(function* () {
        const { send, skills } = yield* makeInsights
        const roots = ["/home/me/.agents/skills", "/work/tool/.agents/skills"]
        const list = codexSkillList(roots, [
          ["commit", 0],
          ["review", 0],
          ["demo", 1],
          ["edited", 0],
          ["unread", 0],
        ])
        const ask = (id: string, cmd: string, turn = id) =>
          send(
            codex({
              session: "c1",
              checkout: { root: "/work/tool" },
              input: [
                list,
                codexDeveloper("Be brief."),
                codexUser("Go on.", `turn-${turn}`),
                codexAssistant("I'll read /home/me/.agents/skills/unread/SKILL.md."),
                codexExec(id, cmd),
                codexExecOutput(id, "…"),
              ],
            }),
          )
        yield* ask("1", "sed -n '1,200p' /home/me/.agents/skills/commit/SKILL.md")
        yield* ask("1", "sed -n '1,200p' /home/me/.agents/skills/commit/SKILL.md")
        yield* ask("2", 'cat "$HOME/.agents/skills/review/SKILL.md"')
        yield* ask("3", "cat ./.agents/skills/demo/SKILL.md")
        yield* ask("4", "ls /home/me/.agents/skills && cat /other/.agents/skills/demo/SKILL.md")
        yield* ask(
          "5",
          "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: /home/me/.agents/skills/edited/SKILL.md\nEOF",
        )
        expect(yield* skills()).toEqual({ commit: 1, review: 1, demo: 1 })

        // Read in two parts in one turn, it is loaded once; in a later turn, again.
        yield* ask("6", "sed -n '200,400p' /home/me/.agents/skills/commit/SKILL.md", "1")
        expect((yield* skills())["commit"]).toBe(1)
        yield* ask("7", "cd /work && head -50 /home/me/.agents/skills/commit/SKILL.md")
        expect((yield* skills())["commit"]).toBe(2)

        // Naming the file is not reading it.
        for (const cmd of [
          "ls -l /home/me/.agents/skills/unread/SKILL.md",
          "wc -l /home/me/.agents/skills/unread/SKILL.md",
          "sed -i 's/a/b/' /home/me/.agents/skills/unread/SKILL.md",
          "cat /home/me/.agents/skills/unread/SKILL.md.bak",
          "cat notes.md && rm /home/me/.agents/skills/unread/SKILL.md",
          "cat notes.md > /home/me/.agents/skills/unread/SKILL.md",
        ]) {
          yield* ask(cmd, cmd)
        }
        expect((yield* skills())["unread"]).toBeUndefined()
      }),
  )

  it.effect("opencode's skill tool counts, by the name it was asked for", () =>
    Effect.gen(function* () {
      const { send, skills, projectsAre } = yield* makeInsights
      const request = opencodeCodex({
        session: "o1",
        folder: "/elsewhere/tool",
        input: [
          codexUser("Load it."),
          { type: "function_call", call_id: "f1", name: "skill", arguments: '{"id":"commit"}' },
          { type: "function_call_output", call_id: "f1", output: "<skill_content>" },
        ],
      })
      yield* send(request)
      yield* send(request)
      expect(yield* skills()).toEqual({ commit: 1 })
      yield* projectsAre([["/elsewhere/tool", 2]])
    }),
  )

  it.effect(
    "skill loads say when counting began, follow the range, and are not kept by account",
    () =>
      Effect.gen(function* () {
        const { home, send, skills } = yield* makeInsights
        yield* send(claudeCode({ session: "s1", messages: [user(...typedSkill("commit"))] }))
        yield* TestClock.adjust(48 * HOUR)
        yield* home.restart
        yield* send(claudeCode({ session: "s2", messages: [user(...typedSkill("review"))] }))

        expect(yield* skills()).toEqual({ review: 1 })
        expect(yield* home.usage("skills", { range: "lifetime" })).toMatchObject({
          countedSince: NOW,
          total: 2,
          rows: [
            { skill: "commit", loads: 1 },
            { skill: "review", loads: 1 },
          ],
        })
        const refused = yield* home.api("GET", "/api/usage/skills?account=work")
        expect(refused.status).toBe(400)
      }),
  )
})

layer(services)("what is read and kept", (it) => {
  it.effect("the provider gets the request as it was sent", () =>
    Effect.gen(function* () {
      const { home, folder, send } = yield* makeInsights
      const main = repository(join(folder, "main"), "git@github.com:owner/tool.git")
      const request = claudeCode({
        session: "s1",
        effort: "high",
        messages: [user(...typedSkill("commit")), environment(main)],
      })
      yield* send(request)
      const received = home.claude.apiRequests().at(-1)
      expect(received?.body).toBe(JSON.stringify(request.body))
      expect(received?.headers["x-claude-code-session-id"]).toBe("s1")
    }),
  )

  it.effect("a request that says nothing it can read is served, and recorded as unknown", () =>
    Effect.gen(function* () {
      const { home, send, rows, skills } = yield* makeInsights
      yield* send(
        claudeCode({
          session: "s1",
          effort: { level: 3 },
          messages: [
            user("Skill folder: /x/commit"),
            { role: "system", content: [{ type: "text", text: "Working in: /x" }] },
            { role: "user", content: [null, 7, { type: "text" }] },
          ],
        }),
      )
      yield* send({
        ...codex({ session: "c1", input: [] }),
        headers: { "session-id": "c1", "x-codex-turn-metadata": "{not json" },
      })
      // A body that is not JSON goes to the provider as well, which says what is wrong with it.
      const answer = yield* home.send("/v1/messages", {
        method: "POST",
        headers: { "x-api-key": yield* home.key },
        body: "{",
      })
      expect(answer.status).toBe(200)

      expect(yield* rows("project")).toEqual([["unknown", 3]])
      expect(yield* rows("effort")).toEqual([["unknown", 3]])
      expect(yield* skills()).toEqual({})
    }),
  )

  it.effect("keeps names and the provider's request id, and no other text of a prompt", () =>
    Effect.gen(function* () {
      const { home, send, projectsAre } = yield* makeInsights
      yield* send(
        claudeCode({
          session: "s1",
          messages: [
            user("xylophone", ...typedSkill("commit", "xylophone")),
            environment("/elsewhere/tool"),
          ],
        }),
      )
      yield* send(codex({ session: "c1", input: [codexUser("xylophone")] }))
      yield* projectsAre([
        ["/elsewhere/tool", 1],
        ["unknown", 1],
      ])

      const kept = readdirSync(home.dataDir)
        .filter((name) => name.startsWith("usage.sqlite"))
        .map((name) => readFileSync(join(home.dataDir, name), "latin1"))
        .join("")
      expect(kept).toContain("commit")
      expect(kept).not.toContain("xylophone")
      expect(kept).not.toContain("Follow these steps")
      // No page shows the request id: it is kept for a session archive to match.
      const db = new Database(join(home.dataDir, "usage.sqlite"), { readonly: true })
      expect(db.query("SELECT request_id FROM usage ORDER BY id").values().flat()).toEqual([
        "req_claude",
        "req_codex",
      ])
      db.close()
    }),
  )

  it.effect("a usage file from before keeps its rows, which read as unknown", () =>
    Effect.gen(function* () {
      const { home, send, rows, projectsAre, skills } = yield* makeInsights
      yield* send(claudeCode({ session: "s1", effort: "high", messages: [user("hi")] }))
      yield* TestClock.adjust(HOUR)
      yield* home.restartAfter(
        Effect.sync(() => {
          const db = new Database(join(home.dataDir, "usage.sqlite"))
          beforeInsights(db)
          db.close()
        }),
      )

      expect(yield* rows("effort")).toEqual([["unknown", 1]])
      expect(yield* rows("agent")).toEqual([["unknown", 1]])
      expect(yield* rows("project")).toEqual([["unknown", 1]])
      expect(yield* skills()).toEqual({})
      expect((yield* home.usage("skills")).countedSince).toBe(NOW + HOUR)
      expect((yield* home.usage("summary", { range: "24h" })).tokens.output).toBe(40)

      // Its session was going when the build changed, and names its folder again.
      yield* send(started("s1", "/elsewhere/tool"))
      yield* projectsAre([["/elsewhere/tool", 2]])
    }),
  )

  it.effect("a breakdown it cannot give names those it can", () =>
    Effect.gen(function* () {
      const { home } = yield* makeInsights
      const answer = yield* home.api("GET", "/api/usage/breakdown?by=folder")
      expect(answer.status).toBe(400)
      expect(answer.json.error).toContain("by=project")
    }),
  )
})
