import { Database } from "bun:sqlite"
import { chmodSync } from "node:fs"
import { join } from "node:path"

import { Clock, Context, Data, Effect, Layer } from "effect"

import type { Provider } from "../accounts/account.ts"
import { ensurePrivateDirectory } from "../atomic-file.ts"
import { resolveDataDir } from "../paths.ts"
import type { HistoryPoint } from "./burn.ts"
import { contextSizes, costOf } from "./prices.ts"
import type { Project, SessionRef } from "./projects.ts"
import { bucketIndex, resolveRange, type ResolvedRange, type UsageRange } from "./ranges.ts"
import {
  type KnownResets,
  type KnownWindow,
  noTokens,
  type TokenCounts,
  totalTokens,
  type UsageRow,
  type UsageStatus,
  type WindowSource,
} from "./usage.ts"

/**
 * The usage store (ADR-0009): one SQLite file, `usage.sqlite` in the data
 * directory, that the daemon alone opens. It keeps a row per proxied
 * generation request, forever, each account's last-known limit windows and
 * how they moved, limit resets and running cooldown, and the name of every account the daemon has held, so
 * usage of an account since removed still says whose it was.
 * Callers record rows and windows and ask range questions; none of them sees
 * SQL, and equivalent cost is computed here at query time, never stored.
 */

export class UsageStoreError extends Data.TaggedError("UsageStoreError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** A cooldown as the store keeps it: until when, epoch milliseconds, and the window that ran out, if any. */
export interface StoredCooldown {
  readonly until: number
  readonly window: string | undefined
}

/** How one limit window moved: its readings, oldest first, each standing until the next. */
export interface WindowHistory {
  readonly accountId: string
  readonly windowId: string
  readonly points: ReadonlyArray<HistoryPoint>
}

/** The equivalent cost of the tokens spent on one model; none when it is unpriced. */
export interface ModelCost {
  readonly model: string
  readonly costUsd: number | undefined
}

/** A range question: `range` in the viewer's zone `tz`, about one account or project, or all. */
export interface UsageQuery {
  readonly range: UsageRange
  readonly tz: string
  readonly accountId?: string | undefined
  /** A project's id, or `unknown` for the usage whose project was not recorded. */
  readonly projectId?: string | undefined
}

export interface RequestCounts {
  readonly total: number
  readonly success: number
  readonly failed: number
  readonly limited: number
  readonly incomplete: number
}

/** `GET /api/usage/summary`: the dashboard's KPI row. */
export interface UsageSummary {
  readonly from: number
  readonly to: number
  readonly requests: RequestCounts
  readonly tokens: TokenCounts
  /** Cache reads over all input; null with no input. */
  readonly cacheHitRate: number | null
  /** Equivalent cost of the priced models only, USD. */
  readonly costUsd: number
  /** Models used in the range that have no price. */
  readonly unpricedModels: ReadonlyArray<string>
  /** About 24 points, each a whole number of chart buckets, oldest first. */
  readonly spark: ReadonlyArray<{
    readonly t: number
    readonly requests: number
    readonly tokens: number
    readonly cacheHitRate: number | null
    readonly costUsd: number
  }>
}

/** What a series measures: total tokens, or equivalent cost in USD. */
export type SeriesMetric = "tokens" | "cost"

/** `GET /api/usage/series?by=model&metric=…`: tokens or equivalent cost per model per bucket. */
export interface UsageSeries {
  readonly from: number
  readonly to: number
  readonly bucketMs: number
  readonly metric: SeriesMetric
  /** Models with some of `metric` in the range, the most first; an unpriced model has no cost. */
  readonly keys: ReadonlyArray<string>
  readonly buckets: ReadonlyArray<{
    readonly t: number
    readonly values: Readonly<Record<string, number>>
  }>
}

export type BreakdownBy = "model" | "account" | "project" | "effort" | "agent"

/** The key of what was not recorded, in a breakdown by project, effort or agent. */
export const UNKNOWN = "unknown"

/** An account as the usage store remembers it: who it is, by the name the owner gave it. */
export interface AccountName {
  readonly id: string
  readonly provider: Provider
  readonly label: string
  readonly email: string
  readonly plan: string
}

/** A `by=account` row's account, as last known; `removedAt` is when it was removed, epoch milliseconds. */
export interface BreakdownAccount extends Omit<AccountName, "id"> {
  readonly removedAt: number | null
}

/** A `by=effort` row's effort: one provider's `high` is not the other's. */
export interface BreakdownEffort {
  readonly provider: Provider
  readonly effort: string
}

export interface BreakdownRow {
  /**
   * A model id; an account id (perhaps of an account since removed); a
   * project's id; an effort as `<provider>:<effort>`; `main` or `subagent`;
   * or `unknown` for what was not recorded.
   */
  readonly key: string
  readonly requests: RequestCounts
  readonly tokens: TokenCounts
  readonly totalTokens: number
  /** Null when the row is wholly unpriced. */
  readonly costUsd: number | null
  /** True when some, but not all, of the row's tokens are unpriced. */
  readonly partlyUnpriced: boolean
  /** The row's share of every token in the range, 0 to 1. */
  readonly share: number
  /** A `by=account` row's account; null when the daemon never knew its name, and for a `by=model` row. */
  readonly account: BreakdownAccount | null
  /** A `by=project` row's project's name; null for `unknown`, and for any other row. */
  readonly project: { readonly name: string } | null
  /** A `by=effort` row's effort; null for `unknown`, and for any other row. */
  readonly effort: BreakdownEffort | null
}

/** `GET /api/usage/skills`: how often each skill was loaded, the most first. */
export interface SkillLoads {
  readonly from: number
  readonly to: number
  /** When this file began counting skill loads, epoch milliseconds: earlier ones are not here. */
  readonly countedSince: number
  readonly total: number
  readonly rows: ReadonlyArray<{ readonly skill: string; readonly loads: number }>
}

/** `GET /api/usage/breakdown`: rows most tokens first. */
export interface UsageBreakdown {
  readonly from: number
  readonly to: number
  readonly by: BreakdownBy
  readonly rows: ReadonlyArray<BreakdownRow>
}

export class UsageStore extends Context.Service<
  UsageStore,
  {
    /** Keeps `row`, and those of its skill loads not kept already. */
    readonly record: (row: UsageRow) => Effect.Effect<void, UsageStoreError>
    /** True once `session`'s project is known. */
    readonly hasProject: (session: SessionRef) => Effect.Effect<boolean, UsageStoreError>
    /** Keeps `project` as the one `session` belongs to, unless it has one already. */
    readonly saveProject: (
      session: SessionRef,
      project: Project,
    ) => Effect.Effect<void, UsageStoreError>
    readonly summary: (query: UsageQuery) => Effect.Effect<UsageSummary, UsageStoreError>
    readonly series: (
      query: UsageQuery,
      metric: SeriesMetric,
    ) => Effect.Effect<UsageSeries, UsageStoreError>
    readonly breakdown: (
      query: UsageQuery,
      by: BreakdownBy,
    ) => Effect.Effect<UsageBreakdown, UsageStoreError>
    /** Skill loads, which belong to a session and so to no one account: `accountId` is not asked. */
    readonly skillLoads: (
      query: Omit<UsageQuery, "accountId">,
    ) => Effect.Effect<SkillLoads, UsageStoreError>
    /** Every account's last-known limit windows. */
    readonly windows: Effect.Effect<
      ReadonlyMap<string, ReadonlyArray<KnownWindow>>,
      UsageStoreError
    >
    /**
     * How every last-known limit window moved since `since`, starting from
     * the reading that still stood then.
     */
    readonly history: (
      since: number,
    ) => Effect.Effect<ReadonlyArray<WindowHistory>, UsageStoreError>
    /** The equivalent cost of `accountId`'s usage after `from` and up to `to`, by model. */
    readonly costBetween: (
      accountId: string,
      from: number,
      to: number,
    ) => Effect.Effect<ReadonlyArray<ModelCost>, UsageStoreError>
    /**
     * Stores `windows` for `accountId`, replacing those with the same ids,
     * drops `removed`, and adds `moved` to the limit history.
     */
    readonly saveWindows: (
      accountId: string,
      windows: ReadonlyArray<KnownWindow>,
      removed: ReadonlyArray<string>,
      moved: ReadonlyArray<KnownWindow>,
    ) => Effect.Effect<void, UsageStoreError>
    /** Forgets `accountId`'s limit windows, their history and its limit resets; its usage rows stay. */
    readonly forgetWindows: (accountId: string) => Effect.Effect<void, UsageStoreError>
    /** Every account's last-known limit resets. */
    readonly resets: Effect.Effect<ReadonlyMap<string, KnownResets>, UsageStoreError>
    /** Stores `resets` as all of `accountId`'s limit resets, replacing those it had. */
    readonly saveResets: (
      accountId: string,
      resets: KnownResets,
    ) => Effect.Effect<void, UsageStoreError>
    /** Every account's cooldown still running at `now`; those that ended are dropped. */
    readonly cooldowns: (
      now: number,
    ) => Effect.Effect<ReadonlyMap<string, StoredCooldown>, UsageStoreError>
    /** Keeps `accountId`'s cooldown, unless one that ends later is already kept. */
    readonly saveCooldown: (
      accountId: string,
      cooldown: StoredCooldown,
    ) => Effect.Effect<void, UsageStoreError>
    /** Forgets `accountId`'s cooldown, which ended before its time. */
    readonly endCooldown: (accountId: string) => Effect.Effect<void, UsageStoreError>
    /**
     * Remembers `accounts` as held, by their names in a list of the accounts
     * read from `readAt`. An account removed after `readAt` stays removed,
     * under the name it was removed with: the list was read before it went.
     * An account missing from the list is not taken for removed, as a list
     * can leave out a file it could not read.
     */
    readonly rememberAccounts: (
      accounts: ReadonlyArray<AccountName>,
      readAt: number,
    ) => Effect.Effect<void, UsageStoreError>
    /** Remembers `account` as removed at `now`, under the name it had then. */
    readonly rememberRemoved: (
      account: AccountName,
      now: number,
    ) => Effect.Effect<void, UsageStoreError>
  }
>()("agent-proxy/UsageStore") {
  /** The store in the data directory resolved from the environment, open until the scope closes. */
  static readonly layer = Layer.effect(
    UsageStore,
    Effect.gen(function* () {
      const dataDir = yield* resolveDataDir
      yield* ensurePrivateDirectory(dataDir).pipe(
        Effect.mapError(
          (cause) =>
            new UsageStoreError({
              message: `Could not open ${dataDir}`,
              cause,
            }),
        ),
      )
      const file = join(dataDir, "usage.sqlite")
      const now = yield* Clock.currentTimeMillis
      return yield* Effect.acquireRelease(
        // Its queries are prepared here too, so a file whose tables are not
        // what its version says fails as one that cannot be opened.
        attempt(`Could not open the usage store ${file}`, () => {
          const db = openDatabase(file)
          try {
            return { db, store: make(db, now) }
          } catch (cause) {
            db.close()
            throw cause
          }
        }),
        (opened) => Effect.sync(() => opened.db.close()),
      ).pipe(
        Effect.map((opened) => opened.store),
        // Usage is a record of the proxy's work, never a condition of it: a
        // store that cannot be opened leaves the daemon serving without one.
        // Logged as a warning, since `daemon start` takes an error logged
        // during startup for a daemon that could not start.
        Effect.catchTag("UsageStoreError", (error) => {
          const reason = notRecorded(file, error.cause)
          return Effect.logWarning("usage is not recorded").pipe(
            Effect.annotateLogs({ reason }),
            Effect.as(unavailable(reason)),
          )
        }),
      )
    }),
  )
}

/** A database whose schema a newer build wrote: this build does not know its tables. */
class SchemaFromNewerBuild extends Data.TaggedError("SchemaFromNewerBuild")<{
  readonly version: number
}> {}

/** Why usage is not recorded, when the store at `file` could not be opened because of `cause`. */
const notRecorded = (file: string, cause: unknown) =>
  cause instanceof SchemaFromNewerBuild
    ? `Usage is not recorded: ${file} was written by a newer agent-proxy build (schema version ${cause.version}; this build knows ${MIGRATIONS.length}). Run that build again to record usage; this one leaves the file as it is.`
    : `Usage is not recorded: the usage store ${file} could not be opened (${cause instanceof Error ? cause.message : String(cause)}). The proxy serves without it. To start a new store, stop the daemon, move the file aside, and start it again.`

/**
 * The store for a database the daemon could not open: it records nothing,
 * so no request waits on it or logs about it, and every usage question is
 * answered with `reason`. Limit windows, limit resets and cooldowns are kept
 * in memory only.
 */
const unavailable = (reason: string) => {
  const refused = Effect.fail(new UsageStoreError({ message: reason }))
  return UsageStore.of({
    record: () => Effect.void,
    // Nothing to record it in, so nothing to look up.
    hasProject: () => Effect.succeed(true),
    saveProject: () => Effect.void,
    summary: () => refused,
    series: () => refused,
    breakdown: () => refused,
    skillLoads: () => refused,
    windows: Effect.succeed(new Map()),
    history: () => refused,
    costBetween: () => refused,
    saveWindows: () => Effect.void,
    forgetWindows: () => Effect.void,
    resets: Effect.succeed(new Map()),
    saveResets: () => Effect.void,
    cooldowns: () => Effect.succeed(new Map()),
    saveCooldown: () => Effect.void,
    endCooldown: () => Effect.void,
    rememberAccounts: () => Effect.void,
    rememberRemoved: () => Effect.void,
  })
}

const attempt = <A>(message: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new UsageStoreError({ message, cause }),
  })

/**
 * Each schema version's step from the one before. A database at version n
 * runs steps n+1 onward, so a new column is a new step, never an edit.
 */
const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE usage (
     id INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     provider TEXT NOT NULL,
     account_id TEXT NOT NULL,
     model TEXT NOT NULL,
     client TEXT NOT NULL,
     session TEXT,
     status TEXT NOT NULL,
     latency_ms INTEGER NOT NULL,
     uncached INTEGER NOT NULL,
     cache_read INTEGER NOT NULL,
     cache_write INTEGER NOT NULL,
     output INTEGER NOT NULL,
     reasoning INTEGER NOT NULL
   );
   CREATE INDEX usage_at ON usage (at);
   CREATE TABLE limit_windows (
     account_id TEXT NOT NULL,
     window_id TEXT NOT NULL,
     used_share REAL NOT NULL,
     resets_at INTEGER NOT NULL,
     as_of INTEGER NOT NULL,
     source TEXT NOT NULL,
     PRIMARY KEY (account_id, window_id)
   );`,
  `ALTER TABLE usage ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE accounts (
     id TEXT PRIMARY KEY,
     provider TEXT NOT NULL,
     label TEXT NOT NULL,
     email TEXT NOT NULL,
     plan TEXT NOT NULL,
     removed_at INTEGER
   );`,
  `CREATE TABLE cooldowns (
     account_id TEXT PRIMARY KEY,
     until INTEGER NOT NULL,
     window_id TEXT
   );`,
  `CREATE TABLE limit_resets (
     account_id TEXT NOT NULL,
     reset_id TEXT NOT NULL,
     name TEXT NOT NULL,
     refills TEXT NOT NULL,
     expires_at INTEGER,
     usable_now INTEGER NOT NULL,
     unavailable_reason TEXT,
     as_of INTEGER NOT NULL,
     PRIMARY KEY (account_id, reset_id)
   );
   CREATE TABLE limit_reset_offers (
     account_id TEXT PRIMARY KEY,
     can_buy INTEGER NOT NULL,
     as_of INTEGER NOT NULL
   );`,
  "ALTER TABLE limit_resets ADD COLUMN granted_at INTEGER;",
  // A spend limit's money, in minor units; null for a window of a plan's allowance.
  `ALTER TABLE limit_windows ADD COLUMN spend_used_minor INTEGER;
   ALTER TABLE limit_windows ADD COLUMN spend_limit_minor INTEGER;
   ALTER TABLE limit_windows ADD COLUMN spend_currency TEXT;
   ALTER TABLE limit_windows ADD COLUMN spend_exponent INTEGER;`,
  // How each limit window moved: a row when its share used or its reset changed.
  `CREATE TABLE limit_history (
     account_id TEXT NOT NULL,
     window_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     used_share REAL NOT NULL,
     resets_at INTEGER NOT NULL,
     PRIMARY KEY (account_id, window_id, at)
   ) WITHOUT ROWID;
   INSERT INTO limit_history (account_id, window_id, at, used_share, resets_at)
     SELECT account_id, window_id, as_of, used_share, resets_at FROM limit_windows;`,
  // What each request was for (ADR-0011); null where it was not recorded, as in every row before this step.
  `ALTER TABLE usage ADD COLUMN effort TEXT;
   ALTER TABLE usage ADD COLUMN agent TEXT;
   ALTER TABLE usage ADD COLUMN request_id TEXT;
   CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE session_projects (
     provider TEXT NOT NULL,
     session TEXT NOT NULL,
     project_id TEXT NOT NULL,
     PRIMARY KEY (provider, session)
   ) WITHOUT ROWID;
   CREATE TABLE skill_loads (
     id TEXT PRIMARY KEY,
     at INTEGER NOT NULL,
     provider TEXT NOT NULL,
     session TEXT,
     skill TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX skill_loads_at ON skill_loads (at);
   CREATE TABLE skill_loads_since (at INTEGER NOT NULL);`,
]

const openDatabase = (file: string) => {
  const db = new Database(file, { create: true, strict: true })
  try {
    chmodSync(file, 0o600)
    // Set first, so a lock another program holds is waited out, even by the switch to WAL.
    db.run("PRAGMA busy_timeout = 5000")
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()
    const from = version?.user_version ?? 0
    // Never migrate down: a newer build would find its own steps undone, run
    // them again, and fail. Its file is left exactly as it is.
    if (from > MIGRATIONS.length) throw new SchemaFromNewerBuild({ version: from })
    db.run("PRAGMA journal_mode = WAL")
    db.transaction(() => {
      for (const [index, step] of MIGRATIONS.entries()) {
        if (index < from) continue
        db.run(step)
      }
      db.run(`PRAGMA user_version = ${MIGRATIONS.length}`)
    })()
    return db
  } catch (cause) {
    db.close()
    throw cause
  }
}

/** The slot every range question groups rows by: 15 minutes, which every bucket boundary falls on. */
const SLOT_MS = 15 * 60_000

/**
 * Each row's context band (prices.ts), in SQL: long-context rates apply to a
 * whole request, so a group's tokens can be priced as one sum only when its
 * requests share a band.
 */
const CONTEXT_BAND =
  contextSizes.length === 0
    ? "0"
    : contextSizes.map((size) => `(uncached + cache_read + cache_write > ${size})`).join(" + ")

/** Where T3 Code keeps a folder for each thread started outside any project. */
const SCRATCH = "/.t3/scratch"

/**
 * The project a stored one is counted as, in SQL: T3 Code names a new folder
 * for each scratch thread, so those outside git count together as the folder
 * that holds them all. Each keeps its own row in the file.
 */
const countedAs = (project: string) =>
  `CASE WHEN ${project} LIKE '/%${SCRATCH}/%'
     THEN substr(${project}, 1, instr(${project}, '${SCRATCH}/') + ${SCRATCH.length - 1})
     ELSE ${project} END`

/** What a range scan can split its groups by, beyond what every one is split by, in SQL. */
const DIMENSIONS = {
  project: countedAs("session_projects.project_id"),
  effort: "usage.provider || ':' || effort",
  agent: "agent",
} as const
type Dimension = keyof typeof DIMENSIONS

/**
 * Which rows of `table` a query asks for, in SQL, and the values it names.
 * `joins` reaches each row's project through its session, when the query, or
 * whatever else the statement selects, needs it.
 */
const conditions = (
  table: "usage" | "skill_loads",
  { accountId, projectId }: Omit<UsageQuery, "range" | "tz">,
  needsProject = projectId !== undefined,
) => {
  return {
    joins:
      !needsProject && projectId === undefined
        ? ""
        : `LEFT JOIN session_projects ON session_projects.provider = ${table}.provider
             AND session_projects.session = ${table}.session`,
    where: [
      ...(accountId === undefined ? [] : ["account_id = $account"]),
      ...(projectId === undefined
        ? []
        : projectId === UNKNOWN
          ? ["session_projects.project_id IS NULL"]
          : [`${DIMENSIONS.project} = ${countedAs("$project")}`]),
    ],
    values: {
      ...(accountId === undefined ? {} : { account: accountId }),
      ...(projectId === undefined || projectId === UNKNOWN ? {} : { project: projectId }),
    },
  }
}

/** One group of rows from a range scan. */
interface Group {
  readonly slot: number
  readonly model: string
  readonly account_id: string
  readonly status: UsageStatus
  /** The scan's dimension; null when it has none, or a row's was not recorded. */
  readonly dimension: string | null
  readonly band: number
  readonly n: number
  readonly uncached: number
  readonly cache_read: number
  readonly cache_write: number
  readonly cache_write_1h: number
  readonly output: number
  readonly reasoning: number
}

/** The part of a group that its tokens and cost are read from. */
type SpentGroup = Omit<Group, "slot" | "account_id" | "status" | "dimension" | "n">

const groupTokens = (group: SpentGroup): TokenCounts => ({
  uncached: group.uncached,
  cacheRead: group.cache_read,
  cacheWrite: group.cache_write,
  cacheWrite1h: group.cache_write_1h,
  output: group.output,
  reasoning: group.reasoning,
})

/** Running sums of requests, tokens and cost, for one row of an answer. */
class Tally {
  requests = { total: 0, success: 0, failed: 0, limited: 0, incomplete: 0 }
  tokens = { ...noTokens }
  costUsd = 0
  pricedTokens = 0
  unpricedTokens = 0

  add(group: Group) {
    this.requests.total += group.n
    this.requests[group.status] += group.n
    const tokens = groupTokens(group)
    this.tokens.uncached += tokens.uncached
    this.tokens.cacheRead += tokens.cacheRead
    this.tokens.cacheWrite += tokens.cacheWrite
    this.tokens.cacheWrite1h += tokens.cacheWrite1h
    this.tokens.output += tokens.output
    this.tokens.reasoning += tokens.reasoning
    const cost = costOf(group.model, tokens, group.band)
    if (cost === undefined) this.unpricedTokens += totalTokens(tokens)
    else {
      this.costUsd += cost
      this.pricedTokens += totalTokens(tokens)
    }
  }

  get total() {
    return totalTokens(this.tokens)
  }

  get cacheHitRate() {
    const input = this.tokens.uncached + this.tokens.cacheRead + this.tokens.cacheWrite
    return input === 0 ? null : this.tokens.cacheRead / input
  }
}

/** The index of `group`'s bucket in `range`, or -1. */
const inBucket = (range: ResolvedRange, group: Group) =>
  bucketIndex(range.starts, range.to, group.slot * SLOT_MS)

/** The store over `db`, opened at `openedAt`. */
const make = (db: Database, openedAt: number) => {
  const insert = db.query(
    `INSERT INTO usage (at, provider, account_id, model, client, session, status, latency_ms,
       uncached, cache_read, cache_write, cache_write_1h, output, reasoning,
       effort, agent, request_id)
     VALUES ($at, $provider, $account, $model, $client, $session, $status, $latency,
       $uncached, $cacheRead, $cacheWrite, $cacheWrite1h, $output, $reasoning,
       $effort, $agent, $requestId)`,
  )
  // Requests repeat the loads before them: the first to say so is when it was loaded.
  const insertSkillLoad = db.query(
    `INSERT INTO skill_loads (id, at, provider, session, skill)
     VALUES ($id, $at, $provider, $session, $skill) ON CONFLICT DO NOTHING`,
  )
  const projectOf = db.query<{ project_id: string }, { provider: string; session: string }>(
    "SELECT project_id FROM session_projects WHERE provider = $provider AND session = $session",
  )
  const insertProject = db.query(
    `INSERT INTO projects (id, name) VALUES ($id, $name)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
  )
  const insertSessionProject = db.query(
    `INSERT INTO session_projects (provider, session, project_id)
     VALUES ($provider, $session, $project) ON CONFLICT DO NOTHING`,
  )
  const projectNames = db.query<{ id: string; name: string }, []>("SELECT id, name FROM projects")
  db.query(
    "INSERT INTO skill_loads_since (at) SELECT $now WHERE NOT EXISTS (SELECT 1 FROM skill_loads_since)",
  ).run({ now: openedAt })
  const countedSince =
    db.query<{ at: number }, []>("SELECT at FROM skill_loads_since").get()?.at ?? openedAt
  /** When the first request `query` asks about ended; none when there is none. */
  const firstAt = (query: UsageQuery) => {
    const { joins, where, values } = conditions("usage", query)
    return db
      .query<{ first: number | null }, Record<string, string>>(
        `SELECT MIN(at) AS first FROM usage ${joins}
         ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}`,
      )
      .get(values)?.first
  }
  /** Every group of rows `query` asks about in a range, split by `by` too when it is given. */
  const groupsIn = (range: ResolvedRange, query: UsageQuery, by: Dimension | undefined) => {
    const { joins, where, values } = conditions("usage", query, by === "project")
    return db
      .query<Group, Record<string, string | number>>(
        `SELECT at / ${SLOT_MS} AS slot, model, account_id, status, ${CONTEXT_BAND} AS band,
           ${by === undefined ? "NULL" : DIMENSIONS[by]} AS dimension,
           COUNT(*) AS n,
           SUM(uncached) AS uncached, SUM(cache_read) AS cache_read,
           SUM(cache_write) AS cache_write, SUM(cache_write_1h) AS cache_write_1h,
           SUM(output) AS output, SUM(reasoning) AS reasoning
         FROM usage ${joins}
         WHERE ${["at >= $from", "at < $to", ...where].join(" AND ")}
         GROUP BY slot, model, account_id, status, band, dimension`,
      )
      .all({ from: range.from, to: range.to, ...values })
  }
  const allWindows = db.query<
    {
      account_id: string
      window_id: string
      used_share: number
      resets_at: number
      as_of: number
      source: WindowSource
      spend_used_minor: number | null
      spend_limit_minor: number | null
      spend_currency: string | null
      spend_exponent: number | null
    },
    []
  >(
    `SELECT account_id, window_id, used_share, resets_at, as_of, source,
       spend_used_minor, spend_limit_minor, spend_currency, spend_exponent
     FROM limit_windows`,
  )
  const upsertWindow = db.query(
    `INSERT INTO limit_windows (account_id, window_id, used_share, resets_at, as_of, source,
       spend_used_minor, spend_limit_minor, spend_currency, spend_exponent)
     VALUES ($account, $id, $used, $resets, $asOf, $source,
       $spendUsed, $spendLimit, $spendCurrency, $spendExponent)
     ON CONFLICT (account_id, window_id) DO UPDATE SET
       used_share = excluded.used_share, resets_at = excluded.resets_at,
       as_of = excluded.as_of, source = excluded.source,
       spend_used_minor = excluded.spend_used_minor,
       spend_limit_minor = excluded.spend_limit_minor,
       spend_currency = excluded.spend_currency, spend_exponent = excluded.spend_exponent`,
  )
  const insertHistory = db.query(
    `INSERT OR REPLACE INTO limit_history (account_id, window_id, at, used_share, resets_at)
     VALUES ($account, $id, $at, $used, $resets)`,
  )
  // Each known window's readings since $since, and the one that still stood
  // then. CROSS JOIN keeps SQLite on the few windows first, so it seeks in
  // the history, which grows forever, rather than scanning it.
  const historySince = db.query<
    { account_id: string; window_id: string; at: number; used_share: number; resets_at: number },
    { since: number }
  >(
    `SELECT h.account_id, h.window_id, h.at, h.used_share, h.resets_at
     FROM limit_windows AS w CROSS JOIN limit_history AS h
       ON h.account_id = w.account_id AND h.window_id = w.window_id
       AND h.at >= COALESCE(
         (SELECT MAX(at) FROM limit_history
          WHERE account_id = w.account_id AND window_id = w.window_id AND at <= $since), 0)
     ORDER BY h.account_id, h.window_id, h.at`,
  )
  const deleteHistory = db.query("DELETE FROM limit_history WHERE account_id = $account")
  const spentOne = db.query<SpentGroup, { from: number; to: number; account: string }>(
    `SELECT model, ${CONTEXT_BAND} AS band,
       SUM(uncached) AS uncached, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
       SUM(cache_write_1h) AS cache_write_1h,
       SUM(output) AS output, SUM(reasoning) AS reasoning
     FROM usage WHERE at > $from AND at <= $to AND account_id = $account
     GROUP BY model, band
     HAVING SUM(uncached + cache_read + cache_write + output) > 0`,
  )
  const deleteWindow = db.query(
    "DELETE FROM limit_windows WHERE account_id = $account AND window_id = $id",
  )
  const deleteWindows = db.query("DELETE FROM limit_windows WHERE account_id = $account")
  const allResets = db.query<
    {
      account_id: string
      reset_id: string
      name: string
      refills: string
      granted_at: number | null
      expires_at: number | null
      usable_now: number
      unavailable_reason: string | null
      as_of: number
    },
    []
  >(
    `SELECT account_id, reset_id, name, refills, granted_at, expires_at, usable_now,
            unavailable_reason, as_of
     FROM limit_resets ORDER BY rowid`,
  )
  const allOffers = db.query<{ account_id: string; can_buy: number; as_of: number }, []>(
    "SELECT account_id, can_buy, as_of FROM limit_reset_offers",
  )
  const insertReset = db.query(
    `INSERT INTO limit_resets
       (account_id, reset_id, name, refills, granted_at, expires_at, usable_now,
        unavailable_reason, as_of)
     VALUES ($account, $id, $name, $refills, $grantedAt, $expiresAt, $usableNow, $reason, $asOf)`,
  )
  const deleteResets = db.query("DELETE FROM limit_resets WHERE account_id = $account")
  const upsertOffer = db.query(
    `INSERT INTO limit_reset_offers (account_id, can_buy, as_of) VALUES ($account, $canBuy, $asOf)
     ON CONFLICT (account_id) DO UPDATE SET can_buy = excluded.can_buy, as_of = excluded.as_of`,
  )
  const deleteOffer = db.query("DELETE FROM limit_reset_offers WHERE account_id = $account")
  const deleteCooldown = db.query("DELETE FROM cooldowns WHERE account_id = $account")
  const deleteEndedCooldowns = db.query("DELETE FROM cooldowns WHERE until <= $now")
  const allCooldowns = db.query<
    { account_id: string; until: number; window_id: string | null },
    []
  >("SELECT account_id, until, window_id FROM cooldowns")
  // Answers in flight together are saved in any order: a cooldown never
  // replaces one that ends later.
  const upsertCooldown = db.query(
    `INSERT INTO cooldowns (account_id, until, window_id) VALUES ($account, $until, $window)
     ON CONFLICT (account_id) DO UPDATE SET until = excluded.until, window_id = excluded.window_id
     WHERE excluded.until > cooldowns.until`,
  )
  const allAccounts = db.query<
    {
      id: string
      provider: Provider
      label: string
      email: string
      plan: string
      removed_at: number | null
    },
    []
  >("SELECT id, provider, label, email, plan, removed_at FROM accounts")
  const upsertHeld = db.query(
    `INSERT INTO accounts (id, provider, label, email, plan, removed_at)
     VALUES ($id, $provider, $label, $email, $plan, NULL)
     ON CONFLICT (id) DO UPDATE SET
       provider = excluded.provider, label = excluded.label, email = excluded.email,
       plan = excluded.plan, removed_at = NULL
     WHERE accounts.removed_at IS NULL OR accounts.removed_at < $readAt`,
  )
  const upsertRemoved = db.query(
    `INSERT INTO accounts (id, provider, label, email, plan, removed_at)
     VALUES ($id, $provider, $label, $email, $plan, $now)
     ON CONFLICT (id) DO UPDATE SET
       provider = excluded.provider, label = excluded.label, email = excluded.email,
       plan = excluded.plan, removed_at = excluded.removed_at`,
  )

  /** `query`'s range as of now. */
  const rangeOf = (query: UsageQuery, now: number) =>
    resolveRange(
      query.range,
      now,
      query.tz,
      query.range.key === "lifetime" ? (firstAt(query) ?? undefined) : undefined,
    )

  /** `query`'s range resolved now, and every group of rows in it, split by `by` too when it is given. */
  const scan = (query: UsageQuery, by?: Dimension) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      attempt("Could not read the usage store", () => {
        const range = rangeOf(query, at)
        return { range, groups: groupsIn(range, query, by) }
      }),
    )

  const record = (row: UsageRow) =>
    attempt("Could not record usage", () => {
      db.transaction(() => {
        insert.run({
          at: row.at,
          provider: row.provider,
          account: row.accountId,
          model: row.model,
          client: row.client,
          session: row.session ?? null,
          status: row.status,
          latency: Math.max(0, Math.round(row.latencyMs)),
          uncached: row.tokens.uncached,
          cacheRead: row.tokens.cacheRead,
          cacheWrite: row.tokens.cacheWrite,
          cacheWrite1h: row.tokens.cacheWrite1h,
          output: row.tokens.output,
          reasoning: row.tokens.reasoning,
          effort: row.effort ?? null,
          agent: row.agent ?? null,
          requestId: row.requestId ?? null,
        })
        for (const { id, skill } of row.skillLoads) {
          insertSkillLoad.run({
            id,
            at: row.at,
            provider: row.provider,
            session: row.session ?? null,
            skill,
          })
        }
      })()
    })

  const hasProject = ({ provider, session }: SessionRef) =>
    attempt(
      "Could not read a session's project",
      () => projectOf.get({ provider, session }) !== null,
    )

  const saveProject = ({ provider, session }: SessionRef, { id, name }: Project) =>
    attempt("Could not save a session's project", () => {
      db.transaction(() => {
        insertProject.run({ id, name })
        insertSessionProject.run({ provider, session, project: id })
      })()
    })

  const summary = (query: UsageQuery) =>
    Effect.map(scan(query), ({ range, groups }): UsageSummary => {
      const all = new Tally()
      const per = Math.max(1, Math.round(range.starts.length / 24))
      const points = Array.from({ length: Math.ceil(range.starts.length / per) }, () => new Tally())
      const unpriced = new Set<string>()
      for (const group of groups) {
        all.add(group)
        if (costOf(group.model, groupTokens(group), group.band) === undefined)
          unpriced.add(group.model)
        const index = inBucket(range, group)
        if (index !== -1) points[Math.floor(index / per)]?.add(group)
      }
      return {
        from: range.from,
        to: range.to,
        requests: all.requests,
        tokens: all.tokens,
        cacheHitRate: all.cacheHitRate,
        costUsd: all.costUsd,
        unpricedModels: [...unpriced].toSorted(),
        spark: points.map((point, index) => ({
          t: range.starts[index * per] ?? range.from,
          requests: point.requests.total,
          tokens: point.total,
          cacheHitRate: point.cacheHitRate,
          costUsd: point.costUsd,
        })),
      }
    })

  const series = (query: UsageQuery, metric: SeriesMetric) =>
    Effect.map(scan(query), ({ range, groups }): UsageSeries => {
      const buckets = range.starts.map((t) => ({
        t,
        values: {} as Record<string, number>,
      }))
      const totals = new Map<string, number>()
      for (const group of groups) {
        const tokens = groupTokens(group)
        const value =
          metric === "tokens" ? totalTokens(tokens) : (costOf(group.model, tokens, group.band) ?? 0)
        if (value === 0) continue
        totals.set(group.model, (totals.get(group.model) ?? 0) + value)
        const bucket = buckets[inBucket(range, group)]
        if (bucket !== undefined)
          bucket.values[group.model] = (bucket.values[group.model] ?? 0) + value
      }
      return {
        from: range.from,
        to: range.to,
        bucketMs: range.bucketMs,
        metric,
        keys: [...totals]
          .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([key]) => key),
        buckets,
      }
    })

  /** Every account the store remembers, by id. */
  const accountNames = () =>
    new Map(
      allAccounts.all().map((row): [string, BreakdownAccount] => [
        row.id,
        {
          provider: row.provider,
          label: row.label,
          email: row.email,
          plan: row.plan,
          removedAt: row.removed_at,
        },
      ]),
    )

  const breakdown = (query: UsageQuery, by: BreakdownBy) =>
    Effect.flatMap(
      scan(query, by === "model" || by === "account" ? undefined : by),
      ({ range, groups }) =>
        attempt("Could not read the usage store", (): UsageBreakdown => {
          const names = by === "account" ? accountNames() : undefined
          const projects =
            by === "project"
              ? new Map(projectNames.all().map((row) => [row.id, { name: row.name }]))
              : undefined
          const rows = new Map<string, Tally>()
          let total = 0
          for (const group of groups) {
            const key =
              by === "model"
                ? group.model
                : by === "account"
                  ? group.account_id
                  : (group.dimension ?? UNKNOWN)
            let tally = rows.get(key)
            if (tally === undefined) {
              tally = new Tally()
              rows.set(key, tally)
            }
            tally.add(group)
            total += totalTokens(groupTokens(group))
          }
          return {
            from: range.from,
            to: range.to,
            by,
            rows: [...rows]
              .map(([key, tally]): BreakdownRow => {
                const wholly = tally.unpricedTokens > 0 && tally.pricedTokens === 0
                const unpricedOnly =
                  wholly || (tally.total === 0 && tally.costUsd === 0 && hasNoPrice(key, by))
                return {
                  key,
                  requests: tally.requests,
                  tokens: tally.tokens,
                  totalTokens: tally.total,
                  costUsd: unpricedOnly ? null : tally.costUsd,
                  partlyUnpriced: tally.unpricedTokens > 0 && tally.pricedTokens > 0,
                  share: total === 0 ? 0 : tally.total / total,
                  account: names?.get(key) ?? null,
                  project:
                    projects?.get(key) ??
                    (by === "project" && key.endsWith(SCRATCH) ? { name: "Scratch" } : null),
                  effort: by === "effort" ? effortOf(key) : null,
                }
              })
              .toSorted((a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key)),
          }
        }),
    )

  const skillLoads = (query: Omit<UsageQuery, "accountId">) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      attempt("Could not read the usage store", (): SkillLoads => {
        const range = rangeOf(query, at)
        const { joins, where, values } = conditions("skill_loads", { projectId: query.projectId })
        const rows = db
          .query<{ skill: string; loads: number }, Record<string, string | number>>(
            `SELECT skill, COUNT(*) AS loads FROM skill_loads ${joins}
             WHERE ${["at >= $from", "at < $to", ...where].join(" AND ")}
             GROUP BY skill ORDER BY loads DESC, skill`,
          )
          .all({ from: range.from, to: range.to, ...values })
        return {
          from: range.from,
          to: range.to,
          countedSince,
          total: rows.reduce((sum, row) => sum + row.loads, 0),
          rows,
        }
      }),
    )

  const windows = attempt("Could not read the limit windows", () => {
    const byAccount = new Map<string, Array<KnownWindow>>()
    for (const row of allWindows.all()) {
      const list = byAccount.get(row.account_id) ?? []
      list.push({
        id: row.window_id,
        usedShare: row.used_share,
        resetsAt: row.resets_at,
        asOf: row.as_of,
        source: row.source,
        spend:
          row.spend_used_minor === null ||
          row.spend_limit_minor === null ||
          row.spend_currency === null ||
          row.spend_exponent === null
            ? undefined
            : {
                usedMinor: row.spend_used_minor,
                limitMinor: row.spend_limit_minor,
                currency: row.spend_currency,
                exponent: row.spend_exponent,
              },
      })
      byAccount.set(row.account_id, list)
    }
    return byAccount
  })

  const history = (since: number) =>
    attempt("Could not read the limit history", () => {
      const histories: Array<WindowHistory & { readonly points: Array<HistoryPoint> }> = []
      for (const row of historySince.all({ since })) {
        let last = histories.at(-1)
        if (last?.accountId !== row.account_id || last.windowId !== row.window_id) {
          last = { accountId: row.account_id, windowId: row.window_id, points: [] }
          histories.push(last)
        }
        last.points.push({ at: row.at, usedShare: row.used_share, resetsAt: row.resets_at })
      }
      return histories
    })

  const costBetween = (accountId: string, from: number, to: number) =>
    attempt("Could not read the usage store", () =>
      spentOne.all({ from, to, account: accountId }).map((group) => ({
        model: group.model,
        costUsd: costOf(group.model, groupTokens(group), group.band),
      })),
    )

  const saveWindows = (
    accountId: string,
    known: ReadonlyArray<KnownWindow>,
    removed: ReadonlyArray<string>,
    moved: ReadonlyArray<KnownWindow>,
  ) =>
    attempt("Could not save the limit windows", () => {
      db.transaction(() => {
        for (const window of moved) {
          insertHistory.run({
            account: accountId,
            id: window.id,
            at: window.asOf,
            used: window.usedShare,
            resets: window.resetsAt,
          })
        }
        for (const window of known) {
          upsertWindow.run({
            account: accountId,
            id: window.id,
            used: window.usedShare,
            resets: window.resetsAt,
            asOf: window.asOf,
            source: window.source,
            spendUsed: window.spend?.usedMinor ?? null,
            spendLimit: window.spend?.limitMinor ?? null,
            spendCurrency: window.spend?.currency ?? null,
            spendExponent: window.spend?.exponent ?? null,
          })
        }
        for (const id of removed) deleteWindow.run({ account: accountId, id })
      })()
    })

  const forgetWindows = (accountId: string) =>
    attempt("Could not forget the limit windows", () => {
      db.transaction(() => {
        deleteWindows.run({ account: accountId })
        deleteHistory.run({ account: accountId })
        deleteResets.run({ account: accountId })
        deleteOffer.run({ account: accountId })
      })()
    })

  const resets = attempt("Could not read the limit resets", () => {
    const byAccount = new Map<string, KnownResets>(
      allOffers
        .all()
        .map((row): [string, KnownResets] => [
          row.account_id,
          { resets: [], canBuy: row.can_buy === 1, asOf: row.as_of },
        ]),
    )
    for (const row of allResets.all()) {
      const known = byAccount.get(row.account_id) ?? { resets: [], canBuy: false, asOf: row.as_of }
      const refills: unknown = JSON.parse(row.refills)
      byAccount.set(row.account_id, {
        ...known,
        resets: [
          ...known.resets,
          {
            id: row.reset_id,
            name: row.name,
            refills: Array.isArray(refills)
              ? refills.filter((id): id is string => typeof id === "string")
              : [],
            grantedAt: row.granted_at ?? undefined,
            expiresAt: row.expires_at ?? undefined,
            usableNow: row.usable_now === 1,
            unavailableReason: row.unavailable_reason ?? undefined,
          },
        ],
      })
    }
    return byAccount
  })

  const saveResets = (accountId: string, known: KnownResets) =>
    attempt("Could not save the limit resets", () => {
      db.transaction(() => {
        deleteResets.run({ account: accountId })
        for (const reset of known.resets) {
          insertReset.run({
            account: accountId,
            id: reset.id,
            name: reset.name,
            refills: JSON.stringify(reset.refills),
            grantedAt: reset.grantedAt ?? null,
            expiresAt: reset.expiresAt ?? null,
            usableNow: reset.usableNow ? 1 : 0,
            reason: reset.unavailableReason ?? null,
            asOf: known.asOf,
          })
        }
        upsertOffer.run({ account: accountId, canBuy: known.canBuy ? 1 : 0, asOf: known.asOf })
      })()
    })

  const endCooldown = (accountId: string) =>
    attempt("Could not end the cooldown", () => {
      deleteCooldown.run({ account: accountId })
    })

  const cooldowns = (now: number) =>
    attempt("Could not read the cooldowns", () =>
      db.transaction(() => {
        deleteEndedCooldowns.run({ now })
        return new Map(
          allCooldowns
            .all()
            .map((row): [string, StoredCooldown] => [
              row.account_id,
              { until: row.until, window: row.window_id ?? undefined },
            ]),
        )
      })(),
    )

  const saveCooldown = (accountId: string, cooldown: StoredCooldown) =>
    attempt("Could not save the cooldown", () => {
      upsertCooldown.run({
        account: accountId,
        until: cooldown.until,
        window: cooldown.window ?? null,
      })
    })

  const rememberAccounts = (accounts: ReadonlyArray<AccountName>, readAt: number) =>
    attempt("Could not remember the accounts", () => {
      db.transaction(() => {
        for (const account of accounts) upsertHeld.run({ ...nameOf(account), readAt })
      })()
    })

  const rememberRemoved = (account: AccountName, now: number) =>
    attempt("Could not remember a removed account", () => {
      upsertRemoved.run({ ...nameOf(account), now })
    })

  return UsageStore.of({
    record,
    hasProject,
    saveProject,
    summary,
    series,
    breakdown,
    skillLoads,
    windows,
    history,
    costBetween,
    saveWindows,
    forgetWindows,
    resets,
    saveResets,
    cooldowns,
    saveCooldown,
    endCooldown,
    rememberAccounts,
    rememberRemoved,
  })
}

/** An account's name alone, without whatever else the object carries, such as credentials. */
const nameOf = ({ id, provider, label, email, plan }: AccountName) => ({
  id,
  provider,
  label,
  email,
  plan,
})

/** True when a model row with no tokens is for an unpriced model, so its cost reads as unknown, not zero. */
const hasNoPrice = (key: string, by: BreakdownBy) =>
  by === "model" && costOf(key, noTokens) === undefined

/** The effort a `by=effort` key names. */
const effortOf = (key: string): BreakdownEffort | null => {
  const [provider, effort] = key.split(":")
  return effort !== undefined && (provider === "claude" || provider === "codex")
    ? { provider, effort }
    : null
}
