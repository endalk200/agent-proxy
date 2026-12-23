import { expect, layer } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"

import {
  claudeLimit,
  limitHeaders,
  modelLimit,
  usageAnswer as claudeUsage,
  usageBasedAnswer,
} from "../support/fake-claude.ts"
import { codexHeaders, usageAnswer as codexUsage } from "../support/fake-codex.ts"
import { HOUR, makeHome, NOW, services } from "../support/usage-home.ts"

// Limit windows, in-process: a real daemon on loopback in a throwaway home,
// fake Claude and Codex backends (API and usage endpoints), and Effect's test
// clock, which moves only when a test moves it. Sockets are real, so a test
// waits in real time for reads the daemon makes on its own. Tests read only
// `GET /api/limits`, `POST /api/limits/refresh`, `/api/events`, and which
// account's requests reach the fakes.

const MINUTE = 60_000

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, init)
const notFound = () => json({ error: "not_found" }, { status: 404 })
const serverError = () => json({ error: "server_error" }, { status: 500 })
const denied = () =>
  json(
    {
      type: "error",
      error: {
        type: "permission_error",
        message: "OAuth authentication is currently not allowed for this organization.",
        details: { error_code: "oauth_not_allowed_for_organization" },
      },
    },
    { status: 403 },
  )

/**
 * Waits in real time until `check` passes, failing after about two seconds.
 * It counts tries, not time: the test clock never moves on its own.
 */
const eventually = <A>(read: Effect.Effect<A>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 1; ; tries++) {
      const value = yield* read
      if (check(value)) return value
      if (tries >= 200) {
        throw new Error(`still not as expected: ${JSON.stringify(value)}`)
      }
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
    }
  })

/** Lets the daemon run for `ms` of real time, for asserting that nothing happens. */
const settle = (ms = 150) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)))

/** The account a request to a fake reached it as, by its seeded `token-<id>`. */
const bearerAccount = (headers: Readonly<Record<string, string>>) =>
  headers["authorization"]?.replace(/^Bearer token-/, "")

type Limits = ReadonlyArray<{
  readonly accountId: string
  readonly asOf: number | null
  readonly windows: ReadonlyArray<Record<string, unknown>>
}>

const windowsOf = (limits: Limits, accountId: string) =>
  limits.find((entry) => entry.accountId === accountId)?.windows ?? []

/** A Claude usage endpoint answer whose 5-hour window is `percent` used and resets at `resetsAt`. */
const claudeFiveHour = (percent: number, resetsAt: number) => ({
  ...claudeUsage,
  five_hour: { utilization: percent, resets_at: new Date(resetsAt).toISOString() },
})

/** Claude's answer when `claim`'s window is used up for the next five days. */
const usedUp = (claim: string, headers: Readonly<Record<string, string>> = {}) =>
  json(
    { type: "error", error: { type: "rate_limit_error", message: "Limit reached." } },
    {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String((NOW + 5 * 24 * HOUR) / 1000),
        "anthropic-ratelimit-unified-representative-claim": claim,
        ...headers,
      },
    },
  )
/** Claude's usage answer with `percent` of the weekly window used, and `fable` of Fable's. */
const weekly = (percent: number, fable = percent) => ({
  five_hour: { utilization: 0, resets_at: null },
  seven_day: {
    utilization: percent,
    resets_at: new Date(NOW + 5 * 24 * HOUR).toISOString(),
  },
  limits: [modelLimit("Fable", fable, new Date(NOW + 5 * 24 * HOUR).toISOString())],
})
const served = () => json({ type: "message", usage: { input_tokens: 1, output_tokens: 1 } })

layer(services)("limit windows", (it) => {
  it.effect(
    "ambiguous Claude permission errors prompt one background check without changing the client response",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "a" }],
          prepare: ({ claude }) => claude.answerUsageWith(() => json(claudeUsage)),
        })
        yield* eventually(home.limits, (all) => windowsOf(all, "a").length > 0)
        const error = {
          error: {
            type: "permission_error",
            message: "OAuth authentication is currently not allowed for this organization.",
          },
        }
        home.claude.answerApiWith(() => json(error, { status: 403 }))
        home.claude.answerUsageWith(serverError)
        expect(yield* home.claudeMessage()).toMatchObject({
          status: 403,
          text: JSON.stringify(error),
        })
        yield* eventually(
          Effect.sync(() => home.claude.usageRequests().length),
          (n) => n === 2,
        )
        yield* home.claudeMessage()
        yield* settle()
        expect(home.claude.usageRequests()).toHaveLength(2)
        expect((yield* home.api("GET", "/api/accounts")).json.accounts[0].status).toBe("active")
      }),
  )

  it.effect("a deferred single-account check reports the remaining provider wait", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "a" }],
        prepare: ({ claude }) => claude.answerUsageWith(denied),
      })
      yield* eventually(
        home.api("GET", "/api/accounts"),
        (r) => r.json.accounts[0].status === "subscription-unavailable",
      )
      home.claude.answerUsageWith(() =>
        json({}, { status: 429, headers: { "retry-after": "120" } }),
      )
      const check = home.send("/api/limits/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "a" }),
      })
      yield* check
      yield* TestClock.adjust("20 seconds")
      expect((yield* check).headers.get("retry-after")).toBe("100")
      expect(home.claude.usageRequests()).toHaveLength(2)
    }),
  )
  it.effect(
    "Claude subscription refusal moves the session and stays excluded across restart until a successful limits check",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [
            { provider: "claude", id: "a" },
            { provider: "claude", id: "b", priority: 2 },
          ],
          prepare: ({ claude }) => claude.answerUsageWith(serverError),
        })
        const message = home.claudeMessage({ session: "sticky" })
        expect((yield* message).status).toBe(200)
        home.claude.answerApiWith((request) =>
          request.headers.get("authorization") === "Bearer token-a"
            ? denied()
            : json({ type: "message" }),
        )
        expect((yield* message).status).toBe(200)
        expect((yield* home.claudeMessage()).status).toBe(200)
        expect(home.claude.apiRequests().map((r) => bearerAccount(r.headers))).toEqual([
          "a",
          "a",
          "b",
          "b",
        ])
        const accounts = home.api("GET", "/api/accounts")
        expect((yield* accounts).json.accounts[0]).toMatchObject({
          status: "subscription-unavailable",
          enabled: true,
          priority: 1,
        })
        home.claude.answerUsageWith(() => json(claudeUsage))
        yield* home.api("POST", "/api/limits/refresh", { accountId: "a" })
        expect((yield* accounts).json.accounts[0].status).toBe("active")
        yield* message
        expect(home.claude.apiRequests().map((r) => bearerAccount(r.headers))).toEqual([
          "a",
          "a",
          "b",
          "b",
          "b",
        ])
        home.claude.answerUsageWith(serverError)
        yield* home.claudeMessage()
        yield* home.restart
        expect((yield* accounts).json.accounts[0].status).toBe("subscription-unavailable")
        home.claude.answerUsageWith(() => json(claudeUsage))
        yield* TestClock.adjust("30 minutes")
        yield* eventually(accounts, (r) => r.json.accounts[0].status === "active")
      }),
  )

  it.effect(
    "a bare 403 prompts a recheck, but only an explicit usage denial removes Claude from routing",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "a" }],
          prepare: ({ claude }) =>
            claude.answerUsageWith(() => new Response("Forbidden", { status: 403 })),
        })
        const accounts = home.api("GET", "/api/accounts")
        yield* eventually(
          Effect.sync(() => home.claude.usageRequests().length),
          (count) => count === 1,
        )
        expect((yield* accounts).json.accounts[0].status).toBe("active")
        const modelError = {
          error: { type: "permission_error", details: { error_code: "model_access_denied" } },
        }
        home.claude.answerApiWith(() => json(modelError, { status: 403 }))
        expect(yield* home.claudeMessage()).toMatchObject({
          status: 403,
          text: JSON.stringify(modelError),
        })
        expect((yield* accounts).json.accounts[0].status).toBe("active")
        home.claude.answerUsageWith(denied)
        yield* TestClock.adjust("5 minutes")
        yield* eventually(accounts, (r) => r.json.accounts[0].status === "subscription-unavailable")
        expect(yield* home.claudeMessage()).toMatchObject({
          status: 400,
          text: expect.stringContaining("Check subscription access"),
        })
        expect(home.claude.apiRequests()).toHaveLength(1)
      }),
  )

  it.effect("replays the original refusal when the only subscription is denied", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "a" }],
        prepare: ({ claude }) => {
          claude.answerApiWith(denied)
          claude.answerUsageWith(notFound)
        },
      })
      expect(yield* home.claudeMessage()).toMatchObject({
        status: 403,
        text: yield* Effect.promise(() => denied().text()),
      })
      expect((yield* home.claudeMessage()).status).toBe(400)
      expect(home.claude.apiRequests()).toHaveLength(1)
    }),
  )

  it.effect("stale Claude limits no longer beat fresh capacity at the same priority", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [
          { provider: "claude", id: "a" },
          { provider: "claude", id: "b" },
        ],
        prepare: ({ claude }) =>
          claude.answerUsageWith((request) =>
            json(
              claudeFiveHour(
                request.headers.get("authorization") === "Bearer token-a" ? 0 : 70,
                NOW + 5 * HOUR,
              ),
            ),
          ),
      })
      const accounts = home.api("GET", "/api/accounts")
      yield* home.api("POST", "/api/limits/refresh", {})
      expect((yield* accounts).json.pools[0].newSessionsAccountId).toBe("a")
      home.claude.answerUsageWith((request) =>
        request.headers.get("authorization") === "Bearer token-a"
          ? serverError()
          : json(claudeFiveHour(70, NOW + 5 * HOUR)),
      )
      yield* TestClock.adjust("30 minutes")
      yield* home.api("POST", "/api/limits/refresh", {})
      const events = yield* home.events
      yield* events.next("snapshot")
      home.claude.answerUsageWith(serverError)
      yield* TestClock.adjust("31 minutes")
      expect(yield* events.next("pools-changed")).toMatchObject({
        pools: [{ newSessionsOrder: ["b", "a"] }],
      })
      expect((yield* accounts).json.pools[0].newSessionsOrder).toEqual(["b", "a"])
    }),
  )
  it.effect(
    "an answer's headers set its account's limit windows, and say so on the event stream",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(notFound),
        })
        const events = yield* home.events
        yield* home.claudeMessage()

        const expected = {
          accountId: "work",
          asOf: NOW,
          windows: [
            {
              id: "five-hour",
              label: "5-hour",
              usedPct: 12,
              resetsAt: 1_795_000_000_000,
              burnPctPerDay: 99.69,
              asOf: NOW,
            },
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 34,
              resetsAt: 1_795_500_000_000,
              burnPctPerDay: 30.22,
              asOf: NOW,
            },
          ],
          limitResets: [],
          canBuyReset: false,
        }
        expect((yield* events.next("limits-changed"))["limits"]).toEqual(expected)
        expect(yield* home.limits).toEqual([expected])
      }),
  )

  it.effect(
    "a seat that pays for each request has a monthly window of the money spent against its limit",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) =>
            claude.answerUsageWith(() => json(usageBasedAnswer(1_000, 4_000))),
        })
        const [read] = yield* eventually(
          home.limits,
          (all: Limits) => windowsOf(all, "work").length === 1,
        )
        expect(read).toMatchObject({
          windows: [
            {
              id: "monthly",
              label: "Monthly",
              usedPct: 25,
              // Claude gives no reset time; its spend month starts on the 1st, UTC.
              resetsAt: Date.UTC(2026, 11, 1),
              spend: { used: 10, limit: 40, currency: "USD" },
            },
          ],
        })
      }),
  )

  it.effect("a seat's spend stays as the usage endpoint read it after a proxied answer", () =>
    Effect.gen(function* () {
      const monthEnd = String(Date.UTC(2026, 11, 1) / 1000)
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json(usageBasedAnswer(126, 4_000)))
          // A usage-based seat's answer gives its spend only as a share, in the overage headers.
          claude.answerApiWith(() =>
            json(
              { id: "msg_fake", type: "message", usage: { input_tokens: 3, output_tokens: 5 } },
              {
                headers: {
                  "anthropic-ratelimit-unified-status": "allowed",
                  "anthropic-ratelimit-unified-representative-claim": "overage",
                  "anthropic-ratelimit-unified-reset": monthEnd,
                  "anthropic-ratelimit-unified-overage-status": "allowed",
                  "anthropic-ratelimit-unified-overage-utilization": "0.03",
                  "anthropic-ratelimit-unified-overage-reset": monthEnd,
                },
              },
            ),
          )
        },
      })
      const before = yield* eventually(
        home.limits,
        (all: Limits) => windowsOf(all, "work").length === 1,
      )
      yield* home.claudeMessage()
      yield* settle()
      expect(yield* home.limits).toEqual(before)
      expect(windowsOf(before, "work")[0]?.["spend"]).toEqual({
        used: 1.26,
        limit: 40,
        currency: "USD",
      })
    }),
  )

  it.effect("a spend whose amounts disagree on currency or scale adds no window", () =>
    Effect.gen(function* () {
      const consistent = usageBasedAnswer(126, 4_000)
      const answers = [
        { ...consistent.spend, used: { amount_minor: 126, currency: "USD", exponent: 3 } },
        { ...consistent.spend, used: { amount_minor: 126, currency: "EUR", exponent: 2 } },
        { ...consistent.spend, limit: { amount_minor: 4000, currency: "USD", exponent: -400 } },
        { ...consistent.spend, used: { amount_minor: 1.5, currency: "USD", exponent: 2 } },
      ]
      for (const spend of answers) {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(() => json({ ...consistent, spend })),
        })
        yield* eventually(
          Effect.sync(() => home.claude.usageRequests().length),
          (reads) => reads >= 1,
        )
        yield* settle()
        expect(windowsOf(yield* home.limits, "work")).toEqual([])
      }
    }),
  )

  it.effect("a seat's spend survives a restart", () =>
    Effect.gen(function* () {
      let up = true
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) =>
          claude.answerUsageWith(() => (up ? json(usageBasedAnswer(126, 4_000)) : notFound())),
      })
      const before = yield* eventually(
        home.limits,
        (all: Limits) => windowsOf(all, "work").length === 1,
      )
      up = false
      yield* home.restart
      yield* settle()
      expect(yield* home.limits).toEqual(before)
      expect(windowsOf(before, "work")[0]?.["spend"]).toEqual({
        used: 1.26,
        limit: 40,
        currency: "USD",
      })
    }),
  )

  it.effect("a Codex answer's windows are named by their length", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "codex", id: "cx" }],
        prepare: ({ codex }) => {
          codex.answerUsageWith(notFound)
          codex.answerApiWith(
            () =>
              new Response("", {
                headers: {
                  ...codexHeaders,
                  "x-codex-secondary-used-percent": "71",
                  "content-type": "text/event-stream",
                },
              }),
          )
        },
      })
      yield* home.codexResponse()
      expect(windowsOf(yield* home.limits, "cx")).toEqual([
        {
          id: "five-hour",
          label: "5-hour",
          usedPct: 12,
          resetsAt: 1_795_000_000_000,
          burnPctPerDay: 99.69,
          asOf: NOW,
        },
        {
          id: "weekly",
          label: "Weekly",
          usedPct: 71,
          resetsAt: 1_795_500_000_000,
          burnPctPerDay: 63.11,
          asOf: NOW,
        },
      ])
    }),
  )

  it.effect("a read that shows room in the used-up window ends the account's cooldown", () =>
    Effect.gen(function* () {
      let used = 100
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json(weekly(used)))
          claude.answerApiWith(() => usedUp("seven_day"))
        },
      })
      const status = Effect.map(home.api("GET", "/api/accounts"), (answer) =>
        String(answer.json.accounts[0].status),
      )
      const refresh = home.api("POST", "/api/limits/refresh", { accountId: "work" })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
      yield* home.claudeMessage()
      home.claude.answerApiWith(served)

      // Still used up, or so nearly that the read may lag: the cooldown stays.
      yield* TestClock.adjust("1 minute")
      yield* refresh
      expect(yield* status).toBe("cooling-down")
      used = 97
      yield* refresh
      expect(yield* status).toBe("cooling-down")

      // Claude reset everyone's limits early: the same window, empty again.
      used = 0
      yield* refresh
      expect(yield* status).toBe("active")
      expect((yield* home.claudeMessage()).status).toBe(200)
    }),
  )

  it.effect("a read asked for before the limit was met never ends its cooldown", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json(weekly(50)))
          claude.answerApiWith(() => usedUp("seven_day"))
        },
      })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
      const arrived = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<Response>()
      home.claude.answerUsageWith(() => {
        arrived.resolve()
        return answer.promise
      })
      const reading = yield* Effect.forkChild(
        home.api("POST", "/api/limits/refresh", { accountId: "work" }),
      )
      yield* Effect.promise(() => arrived.promise)
      yield* TestClock.adjust("1 second")
      yield* home.claudeMessage()
      answer.resolve(json(weekly(50)))
      yield* Fiber.join(reading)

      const accounts = yield* home.api("GET", "/api/accounts")
      expect(accounts.json.accounts[0].status).toBe("cooling-down")
    }),
  )

  it.effect("a read that shows room for a model ends that model's cooldown", () =>
    Effect.gen(function* () {
      let fable = 100
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json(weekly(10, fable)))
          claude.answerApiWith(() => usedUp("seven_day_fable"))
        },
      })
      const refresh = home.api("POST", "/api/limits/refresh", { accountId: "work" })
      const ask = home.claudeMessage({ model: "claude-fable-5-2" })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
      yield* ask
      home.claude.answerApiWith(served)
      yield* TestClock.adjust("1 minute")
      yield* refresh
      expect((yield* ask).status).toBe(429)

      fable = 0
      yield* refresh
      expect((yield* ask).status).toBe(200)
    }),
  )

  it.effect("a read that no longer lists a model's window goes by the account's own", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json({ ...weekly(0), limits: [] }))
          claude.answerApiWith(() => usedUp("seven_day_opus"))
        },
      })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
      yield* home.claudeMessage({ model: "claude-opus-5-5" })
      home.claude.answerApiWith(served)
      yield* TestClock.adjust("1 minute")
      yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
      expect((yield* home.claudeMessage({ model: "claude-opus-5-5" })).status).toBe(200)
    }),
  )

  it.effect("a read that shows room ends a cooldown whose window Claude did not name", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(() => json(weekly(0)))
          claude.answerApiWith(() =>
            json(
              { type: "error", error: { type: "rate_limit_error", message: "Limit reached." } },
              {
                status: 429,
                headers: {
                  "anthropic-ratelimit-unified-status": "rejected",
                  "anthropic-ratelimit-unified-reset": String((NOW + 24 * HOUR) / 1000),
                },
              },
            ),
          )
        },
      })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
      yield* home.claudeMessage()
      yield* TestClock.adjust("1 minute")
      yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
      const accounts = yield* home.api("GET", "/api/accounts")
      expect(accounts.json.accounts[0].status).toBe("active")
    }),
  )

  for (const order of [
    [0, 1],
    [1, 0],
  ] as const) {
    it.effect(
      `a model's Retry-After outlives its used-up window, answered ${order[0] === 0 ? "after" : "before"} it`,
      () =>
        Effect.gen(function* () {
          const waiting: Array<(response: Response) => void> = []
          const home = yield* makeHome({
            accounts: [{ provider: "claude", id: "work" }],
            prepare: ({ claude }) => {
              claude.answerUsageWith(() => json(weekly(0)))
              claude.answerApiWith(() => new Promise<Response>((resolve) => waiting.push(resolve)))
            },
          })
          const ask = home.claudeMessage({ model: "claude-fable-5-2" })
          yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length > 0)
          const asking = yield* Effect.forEach([1, 2], () => Effect.forkChild(ask))
          yield* eventually(
            Effect.sync(() => waiting.length),
            (count) => count === 2,
          )
          const answers = [
            usedUp("seven_day_fable"),
            json({ error: "slow down" }, { status: 429, headers: { "retry-after": "600" } }),
          ]
          for (const [n, which] of order.entries()) {
            waiting[n]?.(answers[which] ?? served())
            yield* settle()
          }
          yield* Effect.forEach(asking, Fiber.join)
          home.claude.answerApiWith(served)

          yield* TestClock.adjust("1 minute")
          yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
          const early = yield* ask
          expect(early.status).toBe(429)
          expect(early.headers.get("retry-after")).toBe("540")
          yield* TestClock.adjust("9 minutes")
          expect((yield* ask).status).toBe(200)
        }),
    )
  }

  it.effect("an account that hits a limit keeps its used-up window beside its cooldown", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => {
          claude.answerUsageWith(notFound)
          claude.answerApiWith(() =>
            json(
              { type: "error", error: { type: "rate_limit_error", message: "Limit reached." } },
              {
                status: 429,
                headers: {
                  ...limitHeaders,
                  "anthropic-ratelimit-unified-status": "rejected",
                  "anthropic-ratelimit-unified-5h-status": "rejected",
                  "anthropic-ratelimit-unified-5h-utilization": "1",
                },
              },
            ),
          )
        },
      })
      yield* home.claudeMessage()
      const accounts = yield* home.api("GET", "/api/accounts")
      expect(accounts.json.accounts[0].status).toBe("cooling-down")
      expect(windowsOf(yield* home.limits, "work")[0]).toMatchObject({
        id: "five-hour",
        usedPct: 100,
      })
    }),
  )

  it.effect(
    "the daemon reads every servable account's usage endpoint at startup, per-model weekly windows included",
    () =>
      Effect.gen(function* () {
        const fableResets = NOW + 3 * 24 * HOUR
        const home = yield* makeHome({
          accounts: [
            { provider: "claude", id: "work" },
            { provider: "codex", id: "cx" },
            { provider: "claude", id: "off", priority: 2, enabled: false },
            { provider: "claude", id: "out", priority: 3, needsSignIn: true },
          ],
          prepare: ({ claude }) =>
            claude.answerUsageWith(() =>
              json({
                ...claudeUsage,
                // As a Max plan answers: `is_active` marks the limit Claude
                // highlights, not one the account has, so a Fable window
                // nothing has spent from yet is inactive.
                limits: [
                  claudeLimit({ kind: "session", percent: 12, is_active: true }),
                  claudeLimit({ kind: "weekly_all", group: "weekly", percent: 34 }),
                  modelLimit("Fable", 80, new Date(fableResets).toISOString()),
                  // A scoped limit that names no model is no window, and the rest still read.
                  claudeLimit({ kind: "weekly_scoped", group: "weekly", percent: 50 }),
                ],
              }),
            ),
        })
        const limits = yield* eventually(
          home.limits,
          (all: Limits) => windowsOf(all, "work").length === 3 && windowsOf(all, "cx").length === 2,
        )
        expect(limits).toEqual([
          {
            accountId: "work",
            asOf: NOW,
            windows: [
              {
                id: "five-hour",
                label: "5-hour",
                usedPct: 12,
                resetsAt: 1_795_000_000_000,
                burnPctPerDay: 99.69,
                asOf: NOW,
              },
              {
                id: "weekly",
                label: "Weekly",
                usedPct: 34,
                resetsAt: 1_795_500_000_000,
                burnPctPerDay: 30.22,
                asOf: NOW,
              },
              {
                id: "weekly:Fable",
                label: "Fable weekly",
                usedPct: 80,
                resetsAt: fableResets,
                burnPctPerDay: 20,
                asOf: NOW,
              },
            ],
            limitResets: [],
            canBuyReset: false,
          },
          { accountId: "off", asOf: null, windows: [], limitResets: [], canBuyReset: false },
          { accountId: "out", asOf: null, windows: [], limitResets: [], canBuyReset: false },
          {
            accountId: "cx",
            asOf: NOW,
            windows: [
              {
                id: "five-hour",
                label: "5-hour",
                usedPct: 12,
                resetsAt: 1_795_000_000_000,
                burnPctPerDay: 99.69,
                asOf: NOW,
              },
              {
                id: "weekly",
                label: "Weekly",
                usedPct: 34,
                resetsAt: 1_795_500_000_000,
                burnPctPerDay: 30.22,
                asOf: NOW,
              },
            ],
            limitResets: [],
            canBuyReset: false,
          },
        ])
        // Read as each account, the way its provider's own clients do.
        expect(home.claude.usageRequests().map((request) => request.headers)).toEqual([
          expect.objectContaining({
            authorization: "Bearer token-work",
            "anthropic-beta": "oauth-2025-04-20",
          }),
        ])
        expect(home.codex.usageRequests().map((request) => request.headers)).toEqual([
          expect.objectContaining({
            authorization: "Bearer token-cx",
            "chatgpt-account-id": "provider-cx",
          }),
        ])
      }),
  )

  it.effect("the newer observation of a window wins, whichever source it came from", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) =>
          claude.answerUsageWith(() =>
            json({
              ...claudeUsage,
              limits: [modelLimit("Fable", 80, new Date(NOW + 24 * HOUR).toISOString())],
            }),
          ),
      })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length === 3)

      // A minute later an answer's headers say the 5-hour window is half used.
      yield* TestClock.adjust("1 minute")
      home.claude.answerApiWith(() =>
        json(
          { type: "message", usage: { input_tokens: 1, output_tokens: 1 } },
          { headers: { ...limitHeaders, "anthropic-ratelimit-unified-5h-utilization": "0.5" } },
        ),
      )
      yield* home.claudeMessage()
      const afterHeaders = windowsOf(yield* home.limits, "work")
      expect(
        afterHeaders.map((window) => [window["id"], window["usedPct"], window["asOf"]]),
      ).toEqual([
        ["five-hour", 50, NOW + MINUTE],
        ["weekly", 34, NOW + MINUTE],
        // Headers never report the Fable window, so the endpoint's stays.
        ["weekly:Fable", 80, NOW],
      ])

      // A minute after that, a refresh reads the endpoint again, which wins.
      yield* TestClock.adjust("1 minute")
      const refreshed = yield* home.api("POST", "/api/limits/refresh", {})
      expect(refreshed.status).toBe(200)
      expect(
        windowsOf(refreshed.json, "work").map((window) => [window["id"], window["usedPct"]]),
      ).toEqual([
        ["five-hour", 12],
        ["weekly", 34],
        ["weekly:Fable", 80],
      ])
    }),
  )

  it.effect("idle accounts are read every 30 minutes, and once just after a window resets", () =>
    Effect.gen(function* () {
      let answer = claudeFiveHour(40, NOW + 10 * MINUTE)
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) => claude.answerUsageWith(() => json(answer)),
      })
      const reads = Effect.sync(() => home.claude.usageRequests().length)
      yield* eventually(reads, (count) => count === 1)
      answer = claudeFiveHour(0, NOW + 5 * HOUR + 10 * MINUTE)

      // The window resets at +10 minutes; the daemon reads again just after.
      yield* TestClock.adjust("10 minutes")
      yield* settle()
      expect(yield* reads).toBe(1)
      yield* TestClock.adjust("1 minute")
      yield* eventually(reads, (count) => count === 2)
      expect(windowsOf(yield* home.limits, "work")[0]).toMatchObject({
        id: "five-hour",
        usedPct: 0,
        asOf: NOW + 11 * MINUTE,
      })

      // Every 30 minutes from startup, each account is read again.
      yield* TestClock.adjust("18 minutes")
      yield* settle()
      expect(yield* reads).toBe(2)
      yield* TestClock.adjust("1 minute")
      yield* eventually(reads, (count) => count === 3)
    }),
  )

  it.effect("reads go one account at a time", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [
          { provider: "claude", id: "a", priority: 1 },
          { provider: "claude", id: "b", priority: 2 },
          { provider: "claude", id: "c", priority: 3 },
        ],
        prepare: ({ claude }) =>
          claude.answerUsageWith(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30))
            return json(claudeUsage)
          }),
      })
      yield* eventually(
        Effect.sync(() => home.claude.usageRequests().length),
        (count) => count === 3,
      )
      // A refresh asked for meanwhile waits its turn too.
      yield* home.api("POST", "/api/limits/refresh", {})
      expect(home.claude.usageRequests()).toHaveLength(6)
      expect(home.claude.peakUsageInFlight()).toBe(1)
    }),
  )

  it.effect(
    "a provider that answers 429 is not read again until its Retry-After passes, an hour at most",
    () =>
      Effect.gen(function* () {
        let busy = true
        const home = yield* makeHome({
          accounts: [
            { provider: "claude", id: "a", priority: 1 },
            { provider: "claude", id: "b", priority: 2 },
          ],
          prepare: ({ claude }) =>
            claude.answerUsageWith(() =>
              busy
                ? json(
                    { error: "rate_limited" },
                    { status: 429, headers: { "retry-after": "7200" } },
                  )
                : json(claudeUsage),
            ),
        })
        const reads = Effect.sync(() => home.claude.usageRequests().length)
        yield* eventually(reads, (count) => count === 1)
        yield* settle()
        // b is not read after a's 429, and a refresh reads nothing either.
        expect(yield* reads).toBe(1)
        const refreshed = yield* home.api("POST", "/api/limits/refresh", {})
        expect(refreshed.status).toBe(200)
        expect(yield* reads).toBe(1)

        // Not at the 30-minute mark, nor just before the hour…
        busy = false
        yield* TestClock.adjust("59 minutes")
        yield* settle()
        expect(yield* reads).toBe(1)
        // …but once an hour has passed, though Retry-After asked for two.
        yield* TestClock.adjust("1 minute")
        yield* eventually(reads, (count) => count >= 2)
        expect(
          windowsOf(
            yield* eventually(home.limits, (all: Limits) => windowsOf(all, "b").length > 0),
            "b",
          ),
        ).toHaveLength(2)
      }),
  )

  it.effect(
    "a broken usage endpoint leaves the windows from headers in place, with their age",
    () =>
      Effect.gen(function* () {
        let broken: () => Response = serverError
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(() => broken()),
        })
        yield* eventually(
          Effect.sync(() => home.claude.usageRequests().length),
          (count) => count === 1,
        )
        yield* home.claudeMessage()
        yield* TestClock.adjust("2 hours")

        const refreshed = yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
        expect(refreshed.status).toBe(200)
        expect(windowsOf(refreshed.json, "work").map((window) => window["asOf"])).toEqual([
          NOW,
          NOW,
        ])

        // An answer of a shape the daemon does not know is no different.
        broken = () => json({ something: "else" })
        const again = yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
        expect(again.status).toBe(200)
        expect(windowsOf(again.json, "work").map((window) => window["asOf"])).toEqual([NOW, NOW])
      }),
  )

  it.effect(
    "a usage answer whose windows cannot be read leaves the last-known windows in place",
    () =>
      Effect.gen(function* () {
        let answer: unknown = codexUsage
        const home = yield* makeHome({
          accounts: [{ provider: "codex", id: "cx" }],
          prepare: ({ codex }) => codex.answerUsageWith(() => json(answer)),
        })
        yield* eventually(home.limits, (all: Limits) => windowsOf(all, "cx").length === 2)
        // The shape it knows, but a reset time it cannot read.
        answer = {
          rate_limit: {
            ...codexUsage.rate_limit,
            primary_window: {
              ...codexUsage.rate_limit.primary_window,
              reset_at: "soon",
              reset_after_seconds: null,
            },
          },
        }
        yield* TestClock.adjust("1 minute")
        const refreshed = yield* home.api("POST", "/api/limits/refresh", { accountId: "cx" })
        expect(
          windowsOf(refreshed.json, "cx").map((window) => [window["id"], window["asOf"]]),
        ).toEqual([
          ["five-hour", NOW],
          ["weekly", NOW],
        ])
      }),
  )

  it.effect(
    "a Claude answer whose 5-hour or weekly window has no utilization leaves the last-known windows in place",
    () =>
      Effect.gen(function* () {
        let answer: unknown = claudeUsage
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(() => json(answer)),
        })
        yield* eventually(home.limits, (all: Limits) => windowsOf(all, "work").length === 2)
        // `percent` is the share used only in a `limits` entry, so this is not
        // a 5-hour window it can read, and the weekly one is not left out.
        answer = {
          five_hour: { percent: 72, resets_at: "2026-11-30T15:00:00Z" },
          limits: [],
        }
        yield* TestClock.adjust("1 minute")
        const refreshed = yield* home.api("POST", "/api/limits/refresh", { accountId: "work" })
        expect(
          windowsOf(refreshed.json, "work").map((window) => [window["id"], window["asOf"]]),
        ).toEqual([
          ["five-hour", NOW],
          ["weekly", NOW],
        ])
      }),
  )

  it.effect(
    "a refresh reads one account when asked to, and refuses an account the daemon does not hold",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [
            { provider: "claude", id: "a", priority: 1 },
            { provider: "claude", id: "b", priority: 2 },
          ],
        })
        yield* eventually(
          Effect.sync(() => home.claude.usageRequests().length),
          (count) => count === 2,
        )
        const refreshed = yield* home.api("POST", "/api/limits/refresh", { accountId: "b" })
        expect(refreshed.status).toBe(200)
        expect(refreshed.json.map((entry: { accountId: string }) => entry.accountId)).toEqual([
          "a",
          "b",
        ])
        expect(
          home.claude
            .usageRequests()
            .slice(2)
            .map((request) => bearerAccount(request.headers)),
        ).toEqual(["b"])

        const unknown = yield* home.api("POST", "/api/limits/refresh", { accountId: "nobody" })
        expect(unknown.status).toBe(404)
      }),
  )

  it.effect("last-known windows survive a restart, as of when they were observed", () =>
    Effect.gen(function* () {
      let up = true
      const home = yield* makeHome({
        accounts: [{ provider: "claude", id: "work" }],
        prepare: ({ claude }) =>
          claude.answerUsageWith(() => (up ? json(claudeUsage) : notFound())),
      })
      const before = yield* eventually(
        home.limits,
        (all: Limits) => windowsOf(all, "work").length === 2,
      )
      up = false
      yield* TestClock.adjust("3 hours")
      yield* home.restart
      yield* settle()
      // Three hours unspent slow the burn rate; nothing else moves.
      const slower = windowsOf(before, "work").map((window) =>
        // The last hour spent none of the 5-hour window. The weekly one's 34%
        // took 27 hours, 21 of which are in the last day.
        Object.assign({}, window, { burnPctPerDay: window["id"] === "weekly" ? 26.44 : 0 }),
      )
      expect(windowsOf(yield* home.limits, "work")).toEqual(slower)
    }),
  )

  it.effect(
    "accounts of equal priority are chosen by the room left in their 5-hour and weekly windows",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          prepare: ({ claude }) =>
            claude.answerUsageWith((request) =>
              bearerAccount(Object.fromEntries(request.headers)) === "busy"
                ? json(claudeFiveHour(90, NOW + HOUR))
                : // A used-up per-model window limits only that model, so it takes no room from the account.
                  json({
                    ...claudeFiveHour(20, NOW + HOUR),
                    limits: [modelLimit("Fable", 100, new Date(NOW + 24 * HOUR).toISOString())],
                  }),
            ),
        })
        // Two accounts at one priority, as a change interrupted between its
        // file writes leaves them, until the daemon next starts.
        yield* home.seed("claude", "busy", 1)
        yield* home.seed("claude", "roomy", 1)
        const refreshed = yield* home.api("POST", "/api/limits/refresh", {})
        expect(windowsOf(refreshed.json, "busy")[0]).toMatchObject({ usedPct: 90 })
        expect(windowsOf(refreshed.json, "roomy")[0]).toMatchObject({ usedPct: 20 })

        // The answers carry no limit headers, so only the endpoint's windows count.
        home.claude.answerApiWith(() =>
          json({ type: "message", usage: { input_tokens: 1, output_tokens: 1 } }),
        )
        yield* home.claudeMessage()
        expect(bearerAccount(home.claude.apiRequests().at(-1)?.headers ?? {})).toBe("roomy")
      }),
  )

  it.effect("an account signed in to while the daemon is idle is read at once", () =>
    Effect.gen(function* () {
      const home = yield* makeHome()
      expect(home.claude.usageRequests()).toHaveLength(0)
      yield* home.signIn("claude")
      yield* eventually(
        Effect.sync(() => home.claude.usageRequests().length),
        (count) => count === 1,
      )
    }),
  )

  it.effect(
    "an answer that only confirms a window's numbers moves its as-of once a minute at most",
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome({
          accounts: [{ provider: "claude", id: "work" }],
          prepare: ({ claude }) => claude.answerUsageWith(notFound),
        })
        const asOf = Effect.map(home.limits, (all: Limits) => all[0]?.asOf)
        yield* home.claudeMessage()
        expect(yield* asOf).toBe(NOW)
        yield* TestClock.adjust("30 seconds")
        yield* home.claudeMessage()
        expect(yield* asOf).toBe(NOW)
        yield* TestClock.adjust("31 seconds")
        yield* home.claudeMessage()
        expect(yield* asOf).toBe(NOW + 61_000)
      }),
  )

  it.effect("removing an account removes its limit windows", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        accounts: [
          { provider: "claude", id: "a", priority: 1 },
          { provider: "claude", id: "b", priority: 2 },
        ],
      })
      yield* eventually(home.limits, (all: Limits) => windowsOf(all, "b").length === 2)
      expect((yield* home.api("DELETE", "/api/accounts/b")).status).toBe(200)
      expect((yield* home.limits).map((entry: { accountId: string }) => entry.accountId)).toEqual([
        "a",
      ])
    }),
  )
})
