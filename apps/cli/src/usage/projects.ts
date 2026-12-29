import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { basename, dirname } from "node:path"

import { Cache, Context, Data, Effect, Exit, Fiber, Layer, type Option } from "effect"

import type { Provider } from "../accounts/account.ts"
import { isThisMachine } from "../daemon/http.ts"
import { UsageStore } from "./store.ts"
import type { SentFolder } from "./usage.ts"

/**
 * Which project each session belongs to (GLOSSARY.md, *Project*). A project
 * is identified by its repository's `origin` remote, so its worktrees and
 * clones count as one; without a remote, by its main checkout's folder; and
 * outside git, by the folder itself. Clients name only a folder, so for one
 * on this machine the daemon asks git whose it is (ADR-0011).
 */

export interface Project {
  /** Its remote without scheme, user or `.git`, such as `github.com/owner/repo`, or its folder. */
  readonly id: string
  readonly name: string
}

/** A session, as its client names it, and whose client that is. */
export interface SessionRef {
  readonly provider: Provider
  readonly session: string
}

const inFolder = (id: string): Project => ({ id, name: basename(id) || id })

const withoutGit = (path: string) => path.replace(/\/+$/, "").replace(/\.git$/, "")

/** Hosts whose paths ignore case, so `Owner/Repo` and `owner/repo` are one repository. */
const IGNORE_CASE = new Set(["github.com", "gitlab.com", "bitbucket.org"])
/** The hosts that serve another's SSH on port 443. */
const SSH_HOSTS: Readonly<Record<string, string>> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
  "altssh.bitbucket.org": "bitbucket.org",
}

/**
 * The project a git remote names, the same for its SSH and HTTPS forms.
 * Nothing but the host and path is kept, so credentials in a URL never are.
 * None for a remote that names no place of its own, such as a relative path.
 */
export const projectOfRemote = (remote: string): Project | undefined => {
  const url = remote.trim()
  if (url.startsWith("/")) {
    const path = withoutGit(url).replace(/\/+$/, "")
    return path === "" ? undefined : inFolder(path)
  }
  // `git@github.com:owner/repo.git`, which is not a URL.
  const scp = /^(?:[^\s/@:]+@)?([^\s/@:]+):(?!\/\/)\/?(.+)$/.exec(url)
  let host = scp?.[1]
  let path = scp?.[2]
  if (scp === null) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === "file:") return projectOfRemote(parsed.pathname)
      host = parsed.hostname
      path = parsed.pathname
    } catch {
      return undefined
    }
  }
  const place = withoutGit(path ?? "").replaceAll(/^\/+|\/+$/g, "")
  // `user:secret@host/path` reads as a host and path too, and holds a credential.
  if (!host || place === "" || (scp !== null && place.includes("@"))) return undefined
  const asked = host.toLowerCase()
  const server = SSH_HOSTS[asked] ?? asked
  return {
    id: `${server}/${IGNORE_CASE.has(server) ? place.toLowerCase() : place}`,
    name: basename(place),
  }
}

/** Git could not say whose folder it is, now: it is missing, refused the folder, or took too long. */
class GitUnavailable extends Data.TaggedError("GitUnavailable")<{
  readonly folder: string
  readonly reason: string
}> {}

/** How long one question to git may take. Nothing waits on the answer but the project's name. */
const GIT_TIMEOUT_MS = 2000

/** The daemon's environment without the `GIT_*` variables that would point git at another repository. */
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  // Messages in English, since one is read below.
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
})

/** What `git <args>` prints in `folder`, or how it failed. It only ever reads. */
const git = (folder: string, args: ReadonlyArray<string>) =>
  Effect.callback<
    { readonly code: number; readonly out: string; readonly err: string },
    GitUnavailable
  >((resume) => {
    const child = execFile(
      "git",
      ["-C", folder, ...args],
      { env: gitEnv(), timeout: GIT_TIMEOUT_MS, encoding: "utf8" },
      (error, out, err) => {
        if (error !== null && typeof error.code !== "number") {
          resume(Effect.fail(new GitUnavailable({ folder, reason: error.message })))
          return
        }
        resume(
          Effect.succeed({
            code: typeof error?.code === "number" ? error.code : 0,
            out: out.trim(),
            err,
          }),
        )
      },
    )
    return Effect.sync(() => child.kill())
  })

/** The project that holds `folder`, a folder on this machine if it exists; its own path when it does not. */
const lookUp = Effect.fnUntraced(function* (folder: string) {
  const real = yield* Effect.promise(() => realpath(folder).catch(() => undefined))
  if (real === undefined) return inFolder(folder)

  const dirs = yield* git(real, [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
  ])
  if (dirs.code !== 0) {
    if (dirs.err.includes("not a git repository")) return inFolder(real)
    return yield* new GitUnavailable({ folder, reason: dirs.err.trim() })
  }
  const origin = yield* git(real, ["remote", "get-url", "origin"])
  const project = origin.code === 0 ? projectOfRemote(origin.out) : undefined
  if (project !== undefined) return project

  // A worktree has its own git dir, and shares its main checkout's.
  const [gitDir = "", common = ""] = dirs.out.split("\n")
  if (basename(common) === ".git") return inFolder(dirname(common))
  if (gitDir !== common) return inFolder(common)
  // A submodule, whose git dir is inside another repository's, or a bare one.
  const top = yield* git(real, ["rev-parse", "--show-toplevel"])
  return inFolder(top.code === 0 && top.out !== "" ? top.out : common)
})

const keyOf = ({ provider, session }: SessionRef) => `${provider}:${session}`

/** How many folders' projects are remembered, and for how long, as a repository can gain a remote. */
const REMEMBERED_FOLDERS = 1000
const REMEMBERED_FOR = "10 minutes"
/** How long until git is asked again about a folder it could not tell the project of. */
const RETRY_AFTER = "1 minute"

export class Projects extends Context.Service<
  Projects,
  {
    /**
     * Records the project a session started in, from the first folder a
     * request of it names; a later one changes nothing. `peer` is the
     * address the client connects from. The lookup goes on by itself: a
     * request never waits for it, and never fails with it. While git cannot
     * tell, each later request asks again about that same first folder.
     */
    readonly startedIn: (
      session: SessionRef,
      folder: SentFolder,
      peer: Option.Option<string>,
    ) => Effect.Effect<void>
    /**
     * Runs `then` once `session`'s project is no longer being looked up: at
     * once, or else by itself later, so whoever it tells reads the project.
     */
    readonly afterLookup: (session: SessionRef, then: Effect.Effect<void>) => Effect.Effect<void>
  }
>()("agent-proxy/Projects") {
  /** Asks git only about folders of clients on this machine, for a daemon listening on `listenHost`. */
  static readonly layer = (listenHost: string) =>
    Layer.effect(
      Projects,
      Effect.gen(function* () {
        const store = yield* UsageStore
        const scope = yield* Effect.scope
        const folders = yield* Cache.makeWith(
          (folder: string) =>
            Effect.tapError(lookUp(folder), ({ reason }) =>
              Effect.logWarning("could not ask git for a folder's project").pipe(
                Effect.annotateLogs({ folder, reason }),
              ),
            ),
          {
            capacity: REMEMBERED_FOLDERS,
            timeToLive: (exit) => (Exit.isSuccess(exit) ? REMEMBERED_FOR : RETRY_AFTER),
          },
        )
        /** The first folder named by each session whose project is not known yet, and the lookup under way. */
        const pending = new Map<
          string,
          {
            readonly folder: SentFolder
            readonly peer: Option.Option<string>
            lookup: Fiber.Fiber<void> | undefined
          }
        >()

        const projectOf = (folder: SentFolder, peer: Option.Option<string>) => {
          const sent = folder.remote === undefined ? undefined : projectOfRemote(folder.remote)
          if (sent !== undefined) return Effect.succeed(sent)
          return peer._tag === "Some" && isThisMachine(peer.value, listenHost)
            ? Cache.get(folders, folder.path)
            : Effect.succeed(inFolder(folder.path))
        }

        return Projects.of({
          startedIn: (session, folder, peer) =>
            Effect.gen(function* () {
              const key = keyOf(session)
              const waiting = pending.get(key)
              if (waiting?.lookup !== undefined) return
              if (waiting === undefined && (yield* store.hasProject(session))) return
              const first = waiting ?? { folder, peer, lookup: undefined }
              pending.set(key, first)
              first.lookup = yield* projectOf(first.folder, first.peer).pipe(
                Effect.flatMap((project) => store.saveProject(session, project)),
                Effect.andThen(Effect.sync(() => pending.delete(key))),
                Effect.catchTags({
                  // Unknown for now: the session's next request asks again.
                  GitUnavailable: () => Effect.void,
                  UsageStoreError: logUnsaved,
                }),
                Effect.ensuring(
                  Effect.sync(() => {
                    first.lookup = undefined
                  }),
                ),
                Effect.asVoid,
                Effect.forkIn(scope),
              )
            }).pipe(Effect.catchTag("UsageStoreError", logUnsaved), Effect.asVoid),
          afterLookup: (session, then) =>
            Effect.suspend(() => {
              const lookup = pending.get(keyOf(session))?.lookup
              return lookup === undefined
                ? then
                : Fiber.await(lookup).pipe(
                    Effect.andThen(then),
                    Effect.forkIn(scope),
                    Effect.asVoid,
                  )
            }),
        })
      }),
    )
}

const logUnsaved = (error: { readonly message: string }) =>
  Effect.logWarning("could not record a session's project").pipe(
    Effect.annotateLogs({ cause: error.message }),
  )
