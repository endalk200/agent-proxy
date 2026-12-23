import { describe, expect, it } from "vitest"

import type { Account, AccountLimits, LimitHistory, LimitWindow } from "./daemon-api.ts"
import {
  type Forecast,
  forecast,
  levelAt,
  poolVerdict,
  poolWindow,
  type PoolWindow,
  runwayText,
  windowRunway,
} from "./runway.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A Wednesday morning, local time. */
const NOW = new Date(2026, 10, 18, 9).getTime()

const limitWindow = (overrides: Partial<LimitWindow> = {}): LimitWindow => ({
  id: "weekly",
  label: "Weekly",
  usedPct: 50,
  resetsAt: NOW + 4 * DAY,
  asOf: NOW,
  burnPctPerDay: 10,
  ...overrides,
})

const say = (window: LimitWindow) => {
  const runway = windowRunway(window, NOW)
  return runway === undefined ? undefined : runwayText(runway, NOW).join("")
}

describe("windowRunway", () => {
  it("says what is left when the window resets first", () => {
    expect(say(limitWindow())).toBe("~10% left at reset")
  })

  it("says when it runs out, and how long before it resets", () => {
    expect(say(limitWindow({ burnPctPerDay: 25 }))).toBe("Runs out Fri 9:00 AM, 2d 0h before reset")
    expect(say(limitWindow({ burnPctPerDay: 100 }))).toBe("Runs out 9:00 PM, 3d 12h before reset")
  })

  it("lasts when it would be used up just as it resets", () => {
    expect(say(limitWindow({ burnPctPerDay: 12.5 }))).toBe("~0% left at reset")
  })

  it("rounds down, never claiming more is left than is", () => {
    expect(say(limitWindow({ burnPctPerDay: 10.01 }))).toBe("~9% left at reset")
  })

  it("says nothing without a burn rate, or of a window used up, untouched, reset or stale", () => {
    expect(say(limitWindow({ burnPctPerDay: undefined }))).toBeUndefined()
    expect(say(limitWindow({ usedPct: 100 }))).toBeUndefined()
    expect(say(limitWindow({ usedPct: 0, burnPctPerDay: 0 }))).toBeUndefined()
    // One that has just been refilled, while the burn rate remembers the last.
    expect(say(limitWindow({ usedPct: 0, burnPctPerDay: 50 }))).toBeUndefined()
    expect(say(limitWindow({ resetsAt: NOW }))).toBeUndefined()
    expect(say(limitWindow({ asOf: NOW - HOUR - 1 }))).toBeUndefined()
  })
})

const account = (id: string, priority: number, status: Account["status"] = "active"): Account => ({
  id,
  provider: "claude",
  label: id,
  email: `${id}@example.com`,
  plan: "Pro",
  priority,
  enabled: true,
  status,
  cooldownEndsAt: null,
  addedAt: "2026-11-01T12:00:00.000Z",
  lastUsedAt: null,
})

interface Held {
  readonly priority: number
  readonly usedPct: number
  /** Days until it resets. */
  readonly resets: number
  /** Points a day, none when left out; undefined from a daemon that does not say. */
  readonly burn?: number | undefined
  readonly capacity?: number
  readonly status?: Account["status"]
  /** Days until its cooldown ends. */
  readonly cooldown?: number
  /** `[days ago, percent used]`. */
  readonly points?: ReadonlyArray<readonly [number, number]>
}

const poolOf = (held: Readonly<Record<string, Held>>): PoolWindow | undefined => {
  const entries = Object.entries(held)
  const limits = new Map(
    entries.map(([id, one]): [string, AccountLimits] => [
      id,
      {
        accountId: id,
        asOf: NOW,
        limitResets: [],
        canBuyReset: false,
        windows: [
          limitWindow({
            usedPct: one.usedPct,
            resetsAt: NOW + one.resets * DAY,
            burnPctPerDay: "burn" in one ? one.burn : 0,
          }),
        ],
      },
    ]),
  )
  const history: LimitHistory = {
    from: NOW - 7 * DAY,
    to: NOW,
    windows: entries.map(([id, one]) => ({
      accountId: id,
      id: "weekly",
      capacity: one.capacity ?? 1,
      burnPctPerDay: one.burn ?? 0,
      points: (one.points ?? []).map(([ago, usedPct]) => ({ at: NOW - ago * DAY, usedPct })),
    })),
  }
  return poolWindow(
    "weekly",
    entries.map(([id, one]) =>
      Object.assign(account(id, one.priority, one.status), {
        cooldownEndsAt:
          one.cooldown === undefined ? null : new Date(NOW + one.cooldown * DAY).toISOString(),
      }),
    ),
    limits,
    history,
    NOW,
  )
}

/** Levels as `[days from now, percent]`. */
const shape = (levels: ReadonlyArray<{ readonly t: number; readonly leftPct: number }> = []) =>
  levels.map(({ t, leftPct }) => [
    Math.round(((t - NOW) / DAY) * 100) / 100,
    Math.round(leftPct * 100) / 100,
  ])

const ahead = (pool: PoolWindow | undefined, days: number): Forecast => {
  if (pool === undefined) throw new Error("no pool")
  return forecast(pool, NOW, NOW + days * DAY)
}

describe("poolWindow", () => {
  it("weighs accounts by what they hold", () => {
    const pool = poolOf({
      big: { priority: 1, usedPct: 50, resets: 3, burn: 20, capacity: 20 },
      small: { priority: 2, usedPct: 0, resets: 5, burn: 5, capacity: 5 },
    })
    expect(pool?.leftPct).toBeCloseTo(60)
    expect(pool?.burnPctPerDay).toBeCloseTo(17)
  })

  it("counts only accounts that can serve", () => {
    const pool = poolOf({
      on: { priority: 1, usedPct: 40, resets: 3 },
      out: { priority: 2, usedPct: 100, resets: 1, status: "cooling-down" },
      off: { priority: 3, usedPct: 0, resets: 3, status: "disabled" },
      gone: { priority: 4, usedPct: 0, resets: 3, status: "needs-sign-in" },
    })
    expect(pool?.members.map((member) => member.account.id)).toEqual(["on", "out"])
    expect(pool?.leftPct).toBeCloseTo(30)
    expect(
      poolOf({ off: { priority: 1, usedPct: 0, resets: 3, status: "disabled" } }),
    ).toBeUndefined()
  })

  it("adds up the past, each reading standing until the next, from the start of the history", () => {
    const pool = poolOf({
      a: {
        priority: 1,
        usedPct: 60,
        resets: 3,
        points: [
          [9, 20],
          [2, 60],
        ],
      },
      b: {
        priority: 2,
        usedPct: 10,
        resets: 3,
        points: [
          [4, 0],
          [1, 10],
        ],
      },
    })
    expect(shape(pool?.past)).toEqual([
      [-7, 80],
      [-4, 90],
      [-2, 70],
      [-1, 65],
      [0, 65],
    ])
  })
})

describe("forecast", () => {
  it("spends the first priority, then the next, and fills each up as it resets", () => {
    // Two equal halves of a pool spent at 20 points a day.
    const plan = ahead(
      poolOf({
        a: { priority: 1, usedPct: 20, resets: 3, burn: 40 },
        b: { priority: 2, usedPct: 0, resets: 5 },
      }),
      4,
    )
    expect(
      plan.shifts.map(({ from, to, accountIds }) => [
        (from - NOW) / DAY,
        (to - NOW) / DAY,
        ...accountIds,
      ]),
    ).toEqual([
      [0, 2, "a"],
      [2, 3, "b"],
      [3, 4, "a"],
    ])
    expect(shape(plan.levels)).toEqual([
      [0, 90],
      [2, 50],
      [3, 30],
      [3, 80],
      [4, 60],
    ])
    expect(shape(plan.byAccount.get("b"))).toEqual([
      [0, 100],
      [2, 100],
      [3, 60],
      [3, 60],
      [4, 60],
    ])
    expect(plan.refills).toEqual([{ t: NOW + 3 * DAY, accountId: "a", gainPct: 50 }])
    expect(plan.out).toBeUndefined()
  })

  it("is out from when the last account is used up until the first one resets", () => {
    const plan = ahead(
      poolOf({
        a: { priority: 1, usedPct: 50, resets: 6, burn: 50 },
        b: { priority: 2, usedPct: 50, resets: 4, burn: 50 },
      }),
      5,
    )
    expect(plan.out).toEqual({ from: NOW + DAY, to: NOW + 4 * DAY })
    expect(shape(plan.levels)).toEqual([
      [0, 50],
      [0.5, 25],
      [1, 0],
      [4, 0],
      [4, 50],
      [5, 0],
    ])
  })

  it("spreads spending over accounts that share a priority", () => {
    const plan = ahead(
      poolOf({
        a: { priority: 1, usedPct: 0, resets: 6, burn: 30 },
        b: { priority: 1, usedPct: 50, resets: 6, burn: 30 },
      }),
      1,
    )
    expect(shape(plan.byAccount.get("a"))).toEqual([
      [0, 100],
      [1, 60],
    ])
    expect(shape(plan.byAccount.get("b"))).toEqual([
      [0, 50],
      [1, 30],
    ])
  })

  it("leaves an account alone until its cooldown ends", () => {
    const cooling = { usedPct: 50, resets: 6, status: "cooling-down" as const }
    const alone = ahead(poolOf({ a: { priority: 1, cooldown: 3, burn: 25, ...cooling } }), 4)
    // Paused, not used up: half of it is still there.
    expect(alone.paused).toEqual({ from: NOW, to: NOW + 3 * DAY })
    expect(alone.out).toBeUndefined()
    expect(shape(alone.levels)).toEqual([
      [0, 50],
      [3, 50],
      [4, 25],
    ])

    // The next account serves meanwhile, and hands back.
    const pair = ahead(
      poolOf({
        a: { priority: 1, cooldown: 1, ...cooling },
        b: { priority: 2, usedPct: 0, resets: 6, burn: 40 },
      }),
      2,
    )
    expect(pair.shifts.map((shift) => shift.accountIds)).toEqual([["b"], ["a"]])
    expect(pair.out).toBeUndefined()
  })

  it("stays level when nothing is spent, and starts out when nothing is left", () => {
    expect(shape(ahead(poolOf({ a: { priority: 1, usedPct: 30, resets: 6 } }), 2).levels)).toEqual([
      [0, 70],
      [2, 70],
    ])
    const spent = ahead(poolOf({ a: { priority: 1, usedPct: 100, resets: 2, burn: 0 } }), 3)
    expect(spent.out).toEqual({ from: NOW, to: NOW + 2 * DAY })
  })
})

const verdict = (held: Readonly<Record<string, Held>>) => {
  const pool = poolOf(held)
  if (pool === undefined) throw new Error("no pool")
  const { tone, head, sub } = poolVerdict(pool, ahead(pool, 7), NOW)
  return [tone, head, sub]
}

describe("forecast of a per-model window", () => {
  it("serves only while the account has some of its own week left", () => {
    const main = poolOf({ a: { priority: 1, usedPct: 90, resets: 5, burn: 20 } })
    const fable = poolOf({ a: { priority: 1, usedPct: 10, resets: 5, burn: 5 } })
    if (main === undefined || fable === undefined) throw new Error("no pool")
    const to = NOW + 7 * DAY
    const plan = forecast(fable, NOW, to, forecast(main, NOW, to))
    expect(plan.out).toEqual({ from: NOW + DAY / 2, to: NOW + 5 * DAY })
    // Nothing is spent of it while the account is out.
    expect(levelAt(plan.levels, NOW + 4 * DAY, false)).toBeCloseTo(87.5)
  })
})

describe("poolVerdict", () => {
  it("tells a cooldown from a used-up week, and still says when the week runs out", () => {
    const held = { priority: 1, usedPct: 30, resets: 5, burn: 30, cooldown: 2 / 24 }
    expect(verdict({ a: { ...held, status: "cooling-down" } })).toEqual([
      "warn",
      "Cooling down",
      "Back in 2h 0m, 11:00 AM; runs out Fri 7:00 PM",
    ])
  })

  it("counts what an account out of the pool was spending, which now falls to the others", () => {
    const pool = poolOf({
      gone: { priority: 1, usedPct: 50, resets: 5, burn: 30, status: "disabled" },
      left: { priority: 2, usedPct: 0, resets: 5, burn: 0 },
    })
    expect(pool?.burnPctPerDay).toBeCloseTo(30)
    expect(pool?.leftPct).toBeCloseTo(100)
  })

  it("does not take an unknown burn rate for none", () => {
    expect(verdict({ a: { priority: 1, usedPct: 30, resets: 2, burn: undefined } })).toEqual([
      "idle",
      "Pace unknown",
      "70% left",
    ])
  })

  it("calls untouched accounts full, however their shares add up", () => {
    const full = { priority: 1, usedPct: 0, resets: 5 }
    expect(verdict({ a: full, b: full, c: full })[2]).toBe("100% left")
  })

  it("says how low a pool that lasts gets, and which account resets first", () => {
    expect(
      verdict({
        a: { priority: 1, usedPct: 20, resets: 3, burn: 40 },
        b: { priority: 2, usedPct: 0, resets: 5 },
      }),
    ).toEqual(["ok", "Lasts the week", "Never below 20%, a resets Sat 9:00 AM"])
  })

  it("says when a pool runs out, urgently within a day, and for how long", () => {
    const held = { priority: 1, usedPct: 50, resets: 4 }
    expect(verdict({ a: { ...held, burn: 25 } })).toEqual([
      "warn",
      "Runs out in 2d 0h",
      "Fri 9:00 AM, 2d 0h before any is back",
    ])
    expect(verdict({ a: { ...held, burn: 100 } })).toEqual([
      "bad",
      "Runs out in 12h 0m",
      "9:00 PM, 3d 12h before any is back",
    ])
  })

  it("says when a used-up pool is back, though nothing is being spent any more", () => {
    expect(verdict({ a: { priority: 1, usedPct: 100, resets: 2 } })).toEqual([
      "bad",
      "None left",
      "Back in 2d 0h, Fri 9:00 AM",
    ])
  })

  it("says a pool nobody spends stays as it is", () => {
    expect(verdict({ a: { priority: 1, usedPct: 30, resets: 2 } })).toEqual([
      "idle",
      "Not being spent",
      "70% left",
    ])
  })
})

describe("levelAt", () => {
  const levels = [
    { t: 0, leftPct: 100 },
    { t: 10, leftPct: 50 },
    { t: 10, leftPct: 90 },
    { t: 20, leftPct: 80 },
  ]
  it("reads a past in steps and a forecast along its lines, after a refill at its moment", () => {
    expect(levelAt(levels, 5, true)).toBe(100)
    expect(levelAt(levels, 5, false)).toBe(75)
    expect(levelAt(levels, 10, false)).toBe(90)
    expect(levelAt(levels, 30, false)).toBe(80)
    expect(levelAt(levels, -1, true)).toBeUndefined()
  })
})
