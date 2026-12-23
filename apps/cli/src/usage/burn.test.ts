import { describe, expect, it } from "@effect/vitest"

import { burnPerDay, type HistoryPoint, sameReading, spentShare } from "./burn.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A Wednesday, 2026-11-18 09:00 UTC. */
const NOW = Date.UTC(2026, 10, 18, 9)
const RESETS = NOW + 3 * DAY

/** A reading `hoursAgo` hours before now of a window `usedPct` percent used. */
const reading = (hoursAgo: number, usedPct: number, resetsAt = RESETS): HistoryPoint => ({
  at: NOW - hoursAgo * HOUR,
  usedShare: usedPct / 100,
  resetsAt,
})

/** Percent of the window a day. */
const perDay = (id: string, points: ReadonlyArray<HistoryPoint>, now = NOW) =>
  Math.round((burnPerDay(id, points, now) ?? 0) * 1000) / 10

describe("spentShare", () => {
  it("adds up what was spent on both sides of a refill", () => {
    // 20 to 50, refilled, then 5 more.
    expect(spentShare("weekly", [reading(9, 20), reading(6, 50), reading(1, 5)])).toBeCloseTo(0.35)
  })

  it("counts what a window that reset on time has used since, even when it is more than before", () => {
    const before = reading(30, 2, NOW - 20 * HOUR)
    expect(spentShare("weekly", [before, reading(1, 40, NOW + 6 * DAY)])).toBeCloseTo(0.4)
  })

  it("adds up to nothing when readings only waver between two roundings", () => {
    const wavering = Array.from({ length: 21 }, (_, i) => reading(21 - i, i % 2 === 0 ? 46 : 46.4))
    expect(spentShare("weekly", wavering)).toBeCloseTo(0)
  })
})

describe("spentShare of readings that fall", () => {
  it("does not take a late, lower reading for a refill", () => {
    const late = [reading(4, 40), reading(3, 60), reading(2, 55), reading(1, 60)]
    expect(spentShare("weekly", late)).toBeCloseTo(0.2)
  })

  it("takes a spend limit's fall for a raised limit, since money is never unspent", () => {
    // $20 of $40, then of $100, then $25 of it.
    const raised = [reading(9, 50), reading(6, 20), reading(1, 25)]
    expect(spentShare("monthly", raised)).toBeCloseTo(0.05)
  })
})

describe("burnPerDay", () => {
  it("measures a weekly window over the last day, from the reading that stood when it began", () => {
    expect(perDay("weekly", [reading(60, 10), reading(30, 40), reading(10, 60)])).toBe(20)
  })

  it("measures a 5-hour window over the last hour", () => {
    expect(perDay("five-hour", [reading(3, 0), reading(2, 40), reading(0.5, 45)])).toBe(120)
  })

  it("falls to nothing once a window goes a whole period unspent", () => {
    expect(perDay("weekly", [reading(80, 10), reading(25, 40)])).toBe(0)
  })

  it("takes a first reading as spent evenly since the window began", () => {
    // Reset in 3 days, so it began 4 days ago: 40% over 4 days.
    expect(perDay("weekly", [reading(0, 40)])).toBe(10)
    // 40% over the 90 hours before a reading 6 hours ago is 8% in the 18 of
    // them that fall in the last day; then 10 points more.
    expect(perDay("weekly", [reading(6, 40), reading(0, 50)])).toBe(18)
  })

  it("starts a monthly window on the 1st, UTC", () => {
    // 17.375 days into November, but the period is the last 7.
    expect(perDay("monthly", [reading(0, 34.75, Date.UTC(2026, 11, 1))])).toBe(2)
  })

  it("does not blow up a window that began minutes ago", () => {
    const resetsAt = NOW + 5 * HOUR - 60_000
    // 2% in the first minute reads as 2% in a quarter of an hour, not in a minute.
    expect(perDay("five-hour", [reading(0, 2, resetsAt)])).toBe(192)
  })

  it("counts what a window first read as it began has used already", () => {
    // 5% at once reads as 5% in a quarter of a day.
    expect(perDay("weekly", [reading(0, 5, NOW + 7 * DAY)])).toBe(20)
  })

  it("has no rate for a window never read", () => {
    expect(burnPerDay("weekly", [], NOW)).toBeUndefined()
  })
})

describe("sameReading", () => {
  it("ignores a reset time rounded differently, and an untouched window's moving one", () => {
    expect(sameReading(reading(1, 40), reading(0, 40, RESETS + 900))).toBe(true)
    expect(sameReading(reading(1, 0), reading(0, 0, RESETS + HOUR))).toBe(true)
  })

  it("tells a share or a reset that moved", () => {
    expect(sameReading(reading(1, 40), reading(0, 41))).toBe(false)
    expect(sameReading(reading(1, 40), reading(0, 40, RESETS + HOUR))).toBe(false)
  })
})
