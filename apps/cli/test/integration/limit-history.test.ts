import { Database } from "bun:sqlite"

import { expect, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"

import { LimitWindows } from "../../src/usage/limit-windows.ts"
import { UsageStore, UsageStoreError } from "../../src/usage/store.ts"
import { modelLimit, streamedMessage } from "../support/fake-claude.ts"
import { beforeInsights, HOUR, makeHome, NOW, services, sse } from "../support/usage-home.ts"

// Limit history, in-process, as in limit-windows.test.ts: a real daemon, fake
// providers and Effect's test clock. Windows move by what the fakes answer to
// `POST /api/limits/refresh`; tests read `GET /api/limits/history` and the
// burn rates on `GET /api/limits`.

const DAY = 24 * HOUR
const RESETS = NOW + 6 * DAY

/** Claude's usage answer with `used` percent of the weekly window spent, and `fable` of Fable's. */
const weekly = (used: number, options: { fable?: number; resetsAt?: number } = {}) => {
  const resets = new Date(options.resetsAt ?? RESETS).toISOString()
  return Response.json({
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: used, resets_at: resets },
    limits: options.fable === undefined ? [] : [modelLimit("Fable", options.fable, resets)],
  })
}

type Home = Effect.Success<ReturnType<typeof makeHome>>

interface Entry {
  readonly accountId: string
  readonly id: string
  readonly capacity: number
  readonly burnPctPerDay: number
  readonly points: ReadonlyArray<{ readonly at: number; readonly usedPct: number }>
}

const historyOf = (home: Home) =>
  Effect.map(
    home.api("GET", "/api/limits/history"),
    ({ json }): ReadonlyArray<Entry> => json.windows,
  )

/** `[hours since the start, percent used]` for each of a window's readings. */
const shape = (entry: Entry | undefined) =>
  entry?.points.map((point) => [(point.at - NOW) / HOUR, point.usedPct])

/**
 * Claude's usage endpoint, answering only while a test reads it: reads the
 * daemon makes on its own as the test clock jumps fail, so every reading is
 * one the test asked for.
 */
const usageEndpoint = (answer: (account: string) => Response) => {
  let open = false
  return {
    handler: (request: Request) =>
      open
        ? answer(request.headers.get("authorization")?.replace("Bearer token-", "") ?? "")
        : new Response("", { status: 500 }),
    read: (home: Home) =>
      Effect.sync(() => (open = true)).pipe(
        Effect.andThen(home.api("POST", "/api/limits/refresh", {})),
        Effect.andThen(Effect.sync(() => (open = false))),
      ),
  }
}

const weeklyBurn = (home: Home) =>
  Effect.map(
    home.limits,
    (all) =>
      all[0].windows.find((window: { readonly id: string }) => window.id === "weekly")
        .burnPctPerDay,
  )

layer(services)("limit history", (it) => {
  it.effect(
    "keeps each weekly reading that moved, across a restart, and the burn rate with it",
    () =>
      Effect.gen(function* () {
        let used = 10
        const { handler, read } = usageEndpoint(() => weekly(used, { fable: used / 2 }))
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(handler),
        })
        yield* read(home)
        // Twice the same: only the first is kept.
        yield* TestClock.adjust("12 hours")
        yield* read(home)
        used = 30
        yield* TestClock.adjust("12 hours")
        yield* read(home)
        used = 34
        yield* TestClock.adjust("12 hours")
        yield* read(home)

        const windows = yield* historyOf(home)
        expect(windows.map(({ accountId, id }) => [accountId, id])).toEqual([
          ["work", "weekly"],
          ["work", "weekly:Fable"],
        ])
        expect(shape(windows[0])).toEqual([
          [0, 10],
          [24, 30],
          [36, 34],
        ])
        // Over the last 24 hours, from the 10% that stood at hour 12.
        expect(yield* weeklyBurn(home)).toBe(24)

        yield* home.restart
        expect(yield* historyOf(home)).toEqual(windows)
        expect(yield* weeklyBurn(home)).toBe(24)
      }),
  )

  it.effect("answers the last 7 days, from the reading that stood when they began", () =>
    Effect.gen(function* () {
      let used = 10
      let resetsAt = RESETS
      const { handler, read } = usageEndpoint(() => weekly(used, { resetsAt }))
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => claude.answerUsageWith(handler),
      })
      yield* read(home)
      used = 20
      yield* TestClock.setTime(NOW + DAY)
      yield* read(home)
      used = 5
      resetsAt = RESETS + 7 * DAY
      yield* TestClock.setTime(NOW + 9 * DAY)
      yield* read(home)

      expect(shape((yield* historyOf(home))[0])).toEqual([
        [24, 20],
        [9 * 24, 5],
      ])
    }),
  )

  it.effect("sizes windows by plan until enough is spent to measure them by what it cost", () =>
    Effect.gen(function* () {
      const used: Record<string, number> = { big: 20, small: 10 }
      const { handler, read } = usageEndpoint((account) => weekly(used[account] ?? 0))
      const home = yield* makeHome({
        accounts: [
          { provider: "claude", id: "big", priority: 1, plan: "Max 20x" },
          { provider: "claude", id: "small", priority: 2, plan: "Max 5x" },
        ],
        prepare: ({ claude }) => {
          claude.answerUsageWith(handler)
          // $0.30 of Sonnet 4.6 input a message, with no limit headers.
          claude.answerApiWith(() =>
            sse(streamedMessage({ input: 100_000, cacheRead: 0, cacheWrite: 0, output: 0 }), {}),
          )
        },
      })
      yield* read(home)
      const capacities = Effect.map(historyOf(home), (windows) =>
        Object.fromEntries(
          windows.map((entry) => [entry.accountId, Math.round(entry.capacity * 1000) / 1000]),
        ),
      )
      expect(yield* capacities).toEqual({ big: 20, small: 5 })

      yield* TestClock.adjust("1 hour")
      const served = yield* home.claudeMessage({ model: "claude-sonnet-4-6" })
      expect(served.status).toBe(200)
      used["big"] = 30
      yield* read(home)
      expect((yield* home.usage("summary", { range: "24h" })).costUsd).toBeCloseTo(0.3)
      // $0.30 took 10% of `big`, so it holds $3; `small` has a quarter of its plan.
      expect(yield* capacities).toEqual({ big: 3, small: 0.75 })

      // Spending no reading has caught up with yet says nothing about it.
      yield* TestClock.adjust("1 minute")
      yield* home.claudeMessage({ model: "claude-sonnet-4-6" })
      expect(yield* capacities).toEqual({ big: 3, small: 0.75 })

      // What an unpriced model cost is unknown, so plans say it again.
      yield* home.claudeMessage({ model: "claude-unpriced-1" })
      used["big"] = 40
      yield* TestClock.adjust("1 minute")
      yield* read(home)
      expect(yield* capacities).toEqual({ big: 20, small: 5 })
    }),
  )

  it.effect(
    "starts from the windows known before there was a history, and forgets a removed account's",
    () =>
      Effect.gen(function* () {
        const { handler, read } = usageEndpoint(() => weekly(10))
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(handler),
        })
        yield* read(home)
        yield* home.restartAfter(
          Effect.sync(() => {
            // The file as the build before limit history left it.
            const db = new Database(`${home.dataDir}/usage.sqlite`)
            beforeInsights(db)
            db.run("DROP TABLE limit_history")
            db.run("PRAGMA user_version = 6")
            db.close()
          }),
        )
        expect(shape((yield* historyOf(home))[0])).toEqual([[0, 10]])

        expect((yield* home.api("DELETE", "/api/accounts/work")).status).toBe(200)
        const db = new Database(`${home.dataDir}/usage.sqlite`, { readonly: true })
        expect(db.query("SELECT * FROM limit_history").all()).toEqual([])
        db.close()
      }),
  )

  it.effect("does not trust a measurement spent mostly outside the proxy", () =>
    Effect.gen(function* () {
      const used: Record<string, number> = { through: 20, outside: 10 }
      const { handler, read } = usageEndpoint((id) => weekly(used[id] ?? 0))
      const home = yield* makeHome({
        accounts: [
          { provider: "claude", id: "through", priority: 1, plan: "Max 5x" },
          { provider: "claude", id: "outside", priority: 2, plan: "Max 5x" },
        ],
        prepare: ({ claude }) => {
          claude.answerUsageWith(handler)
          claude.answerApiWith(() =>
            sse(streamedMessage({ input: 100_000, cacheRead: 0, cacheWrite: 0, output: 0 }), {}),
          )
        },
      })
      yield* read(home)
      yield* TestClock.adjust("1 hour")
      yield* home.claudeMessage({ model: "claude-sonnet-4-6" })
      yield* home.api("PATCH", "/api/accounts/through", { enabled: false })
      yield* home.claudeMessage({ model: "claude-sonnet-4-6" })
      yield* home.api("PATCH", "/api/accounts/through", { enabled: true })
      // The same $0.30 on each, for 10% of one and 60% of the other.
      used["through"] = 30
      used["outside"] = 70
      yield* read(home)
      const windows = yield* historyOf(home)
      expect(windows.map(({ capacity }) => Math.round(capacity * 1000) / 1000)).toEqual([3, 3])
      // 60 points in the last hour, and the 10 before spread over the day the window had run.
      expect(windows.find(({ accountId }) => accountId === "outside")?.burnPctPerDay).toBeCloseTo(
        69.6,
        1,
      )
    }),
  )

  it.effect("keeps a window's history while its provider leaves it out for a while", () =>
    Effect.gen(function* () {
      let fable: number | undefined = 5
      const { handler, read } = usageEndpoint(() =>
        weekly(10, fable === undefined ? {} : { fable }),
      )
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => claude.answerUsageWith(handler),
      })
      for (const next of [5, 50, undefined, 55]) {
        fable = next
        yield* read(home)
        yield* TestClock.adjust("10 hours")
      }
      const burn = Effect.map(
        home.limits,
        (all) =>
          all[0].windows.find((window: { readonly id: string }) => window.id === "weekly:Fable")
            .burnPctPerDay,
      )
      // Of the 5, 50 and 55 read at hours 0, 10 and 30, only the last is in the day before hour 40.
      expect(yield* burn).toBe(5)
      yield* home.restart
      expect(yield* burn).toBe(5)
    }),
  )

  it.effect("records a change again when saving it failed", () => {
    const unused = Effect.die("not used by this test")
    const saved: Array<number> = []
    let failing = false
    const store = Layer.succeed(
      UsageStore,
      UsageStore.of({
        record: () => unused,
        summary: () => unused,
        series: () => unused,
        breakdown: () => unused,
        hasProject: () => unused,
        saveProject: () => unused,
        skillLoads: () => unused,
        windows: Effect.succeed(new Map()),
        history: () => Effect.succeed([]),
        costBetween: () => unused,
        saveWindows: (_account, _windows, _removed, moved) =>
          failing
            ? Effect.fail(new UsageStoreError({ message: "the disk is full" }))
            : Effect.sync(() => {
                saved.push(...moved.map((window) => window.usedShare))
              }),
        forgetWindows: () => unused,
        resets: Effect.succeed(new Map()),
        saveResets: () => unused,
        cooldowns: () => unused,
        saveCooldown: () => unused,
        endCooldown: () => unused,
        rememberAccounts: () => unused,
        rememberRemoved: () => unused,
      }),
    )
    return Effect.gen(function* () {
      const limits = yield* LimitWindows
      const say = (usedShare: number, at: number) =>
        limits.observe("work", [{ id: "weekly", usedShare, resetsAt: RESETS }], "endpoint", at)
      yield* say(0.4, NOW)
      failing = true
      yield* say(0.6, NOW + HOUR)
      failing = false
      yield* say(0.6, NOW + 2 * HOUR)
      expect(saved).toEqual([0.4, 0.6])
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is its own entry point
    }).pipe(Effect.provide(LimitWindows.layer.pipe(Layer.provide(store))))
  })
})
