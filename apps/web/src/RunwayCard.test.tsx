import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { App } from "./App.tsx"
import { account, type FakeDaemon, fakeDaemon, type FakeWindow } from "./test/fake-daemon.ts"
import { textOf } from "./test/queries.ts"

// The Accounts page's runway card, against a fake daemon API, found by ARIA role
// and name. The page's clock is pinned (timers still run) at 15:00 on a
// Tuesday in Tokyo, the time zone tests run in.

const NOW = Date.parse("2026-11-17T06:00:00Z")
const HOUR = 3_600_000
const DAY = 24 * HOUR

beforeEach(() => {
  vi.setSystemTime(NOW)
  window.history.replaceState(null, "", "/accounts")
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const week = (
  usedPct: number,
  days: number,
  burnPctPerDay: number,
  model?: string,
): FakeWindow => ({
  id: model === undefined ? "weekly" : `weekly:${model}`,
  label: model === undefined ? "Weekly" : `${model} weekly`,
  usedPct,
  resetsAt: NOW + days * DAY,
  burnPctPerDay,
})

/** Work, four times Home's size, on Claude; carol alone on Codex. */
const pools = (): FakeDaemon => {
  const daemon = fakeDaemon({
    accounts: [
      account({ id: "a1", label: "Work", plan: "Max 20x" }),
      account({ id: "a2", label: "Home", priority: 2, plan: "Max 5x" }),
      account({ id: "c1", provider: "codex", label: "carol" }),
    ],
    pools: [
      { provider: "claude", newSessionsAccountId: "a1" },
      { provider: "codex", newSessionsAccountId: "c1" },
    ],
  })
  daemon.setLimits("a1", [week(50, 2, 10), week(80, 2, 40, "Fable")])
  daemon.setLimits("a2", [week(0, 5, 0), week(100, 5, 0, "Fable")])
  daemon.setLimits("c1", [week(75, 4, 50)])
  daemon.history = [
    {
      accountId: "a1",
      id: "weekly",
      capacity: 20,
      burnPctPerDay: 0,
      points: [
        { at: NOW - 3 * DAY, usedPct: 30 },
        { at: NOW - DAY, usedPct: 40 },
      ],
    },
    { accountId: "a1", id: "weekly:Fable", capacity: 20, burnPctPerDay: 0, points: [] },
    {
      accountId: "a2",
      id: "weekly",
      capacity: 5,
      burnPctPerDay: 0,
      points: [{ at: NOW - 3 * DAY, usedPct: 0 }],
    },
    { accountId: "a2", id: "weekly:Fable", capacity: 5, burnPctPerDay: 0, points: [] },
    {
      accountId: "c1",
      id: "weekly",
      capacity: 1,
      burnPctPerDay: 0,
      points: [{ at: NOW - DAY, usedPct: 25 }],
    },
  ]
  return daemon
}

const show = (daemon: FakeDaemon) =>
  render(
    <App
      fetch={daemon.fetch}
      openEvents={daemon.openEvents}
      reopenDelay={20}
      usageThrottle={{ kpis: 1000, charts: 50 }}
    />,
  )

const lane = (name: string) => screen.findByRole("region", { name: `${name} runway` })
const chartOf = (region: HTMLElement) =>
  within(region).getByRole("group", { name: /share left over time/ })

describe("the runway card", () => {
  it("says whether each pool's week lasts, accounts counting by what they hold", async () => {
    show(pools())
    // Claude: half of Work's 80% of the pool and all of Home's 20%, less 8 points a day until Work resets.
    const claude = textOf(await lane("Claude"))
    expect(claude).toContain("Claude 2 accounts All models Fable")
    expect(claude).toContain("now 60%")
    expect(claude).toContain(
      "Lasts the week Never below 44%, Work resets Thu 3:00 PM Spending 8.0% a day",
    )
    // Fable is out in half a day, whatever is left for other models.
    expect(claude).toContain("Fable: runs out in 12h 0m 3:00 AM, 1d 12h before any is back")
    expect((await lane("Codex")).dataset["tone"]).toBe("bad")
    expect(textOf(await lane("Codex"))).toContain(
      "Runs out in 12h 0m 3:00 AM, 3d 12h before any is back Spending 50.0% a day",
    )
  })

  it("is on the Accounts page, not on the Dashboard", async () => {
    window.history.replaceState(null, "", "/")
    show(pools())
    await screen.findByRole("region", { name: "Limit windows" })
    expect(screen.queryByRole("region", { name: "Runway" })).toBeNull()
  })

  it("reads any moment with the arrow keys, account by account, past and forecast", async () => {
    show(pools())
    const chart = chartOf(await lane("Claude"))
    act(() => chart.focus())
    fireEvent.keyDown(chart, { key: "ArrowRight" })
    expect(textOf(await within(chart).findByRole("tooltip"))).toBe(
      "Tue, Nov 17, 6:00 PM · forecast 59% pool left 12% Fable Work 49% Home 100%",
    )
    // Only the lane being read shows it.
    expect(within(await lane("Codex")).queryByRole("tooltip")).toBeNull()

    for (let i = 0; i < 9; i++) fireEvent.keyDown(chart, { key: "ArrowLeft" })
    // A day ago, just as Work reached 40% used; Fable was not recorded yet.
    expect(textOf(within(chart).getByRole("tooltip"))).toBe(
      "Mon, Nov 16, 3:00 PM 68% pool left — Fable Work 60% Home 100%",
    )
    fireEvent.blur(chart)
    expect(within(chart).queryByRole("tooltip")).toBeNull()
  })

  it("hides a window's line, but never the last one", async () => {
    show(pools())
    const shown = within(await lane("Claude")).getByRole("group", { name: "Claude windows shown" })
    const all = within(shown).getByRole("button", { name: "All models" })
    const fable = within(shown).getByRole("button", { name: "Fable" })
    fireEvent.click(all)
    expect(all.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(fable)
    expect(fable.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(all)
    expect(all.getAttribute("aria-pressed")).toBe("true")
  })

  it("follows limits as they change, and reads their history again", async () => {
    const daemon = pools()
    show(daemon)
    const codex = await lane("Codex")
    act(() => daemon.setLimits("c1", [week(0, 7, 5)]))
    await waitFor(() => expect(textOf(codex)).toContain("Lasts the week Never below 65%"))
    daemon.history = [
      {
        accountId: "c1",
        id: "weekly",
        capacity: 1,
        burnPctPerDay: 0,
        points: [{ at: NOW - 6 * HOUR, usedPct: 90 }],
      },
    ]
    const chart = chartOf(codex)
    fireEvent.keyDown(chart, { key: "ArrowLeft" })
    expect(textOf(within(chart).getByRole("tooltip"))).toContain("75% pool left")
    act(() => daemon.setLimits("c1", [week(1, 7, 5)]))
    await waitFor(() =>
      expect(textOf(within(chart).getByRole("tooltip"))).toContain("10% pool left"),
    )
  })

  it("says the pace is unknown with a daemon from before burn rates and history", async () => {
    const daemon = pools()
    daemon.history = undefined
    daemon.setLimits("c1", [{ ...week(75, 4, 0), burnPctPerDay: undefined }])
    show(daemon)
    const codex = textOf(await lane("Codex"))
    expect(codex).toContain("Pace unknown 25% left")
    expect(codex).not.toMatch(/Recorded since|a day/)
    expect(textOf(screen.getByRole("region", { name: "Runway" }))).toContain(
      "accounts count as the same size",
    )
  })

  it("stays readable by touch once the finger lifts, until a tap elsewhere", async () => {
    show(pools())
    const chart = chartOf(await lane("Claude"))
    fireEvent.pointerDown(chart, { pointerType: "touch", clientX: 300 })
    fireEvent.pointerLeave(chart, { pointerType: "touch" })
    expect(within(chart).getByRole("tooltip")).toBeTruthy()
    fireEvent.pointerDown(document.body, { pointerType: "touch" })
    expect(within(chart).queryByRole("tooltip")).toBeNull()
  })

  it("shows one tooltip, in the lane read last, and leaves browser shortcuts alone", async () => {
    show(pools())
    const claude = chartOf(await lane("Claude"))
    const codex = chartOf(await lane("Codex"))
    // The browser goes back on this one: not prevented.
    expect(fireEvent.keyDown(claude, { key: "ArrowLeft", altKey: true })).toBe(true)
    expect(screen.queryByRole("tooltip")).toBeNull()
    fireEvent.keyDown(claude, { key: "ArrowRight" })
    fireEvent.pointerMove(codex, { clientX: 300 })
    expect(screen.getAllByRole("tooltip")).toHaveLength(1)
    expect(within(codex).getByRole("tooltip")).toBeTruthy()
  })

  it("shows what is left of a lane when the only window shown goes away", async () => {
    const daemon = pools()
    show(daemon)
    const claude = await lane("Claude")
    fireEvent.click(within(claude).getByRole("button", { name: "All models" }))
    act(() => {
      daemon.setLimits("a1", [week(50, 2, 10)])
      daemon.setLimits("a2", [week(0, 5, 0)])
    })
    await waitFor(() => expect(within(claude).queryByRole("button")).toBeNull())
    fireEvent.keyDown(chartOf(claude), { key: "ArrowRight" })
    expect(textOf(within(claude).getByRole("tooltip"))).toContain("59% pool left")
  })

  it("says where sessions go once a pool with a pay-per-request seat runs out", async () => {
    const daemon = pools()
    daemon.accounts = [
      ...daemon.accounts,
      account({ id: "c2", provider: "codex", label: "Office", priority: 2 }),
    ]
    daemon.setLimits("c2", [
      {
        id: "monthly",
        label: "Monthly",
        usedPct: 3,
        resetsAt: NOW + 13 * DAY,
        spend: { used: 1, limit: 40, currency: "USD" },
      },
    ])
    show(daemon)
    expect(textOf(await lane("Codex"))).toContain(
      "While none is left, sessions go to Office, which pays for each request.",
    )
    expect(textOf(await lane("Claude"))).not.toContain("While none is left")
  })

  it("says when a pool's readings are from once they are stale", async () => {
    const daemon = pools()
    daemon.setLimits("c1", [{ ...week(75, 4, 50), asOf: NOW - 3 * HOUR }])
    show(daemon)
    expect(textOf(await lane("Codex"))).toContain("As of 12:00 PM (3 hr ago)")
    expect(textOf(await lane("Claude"))).not.toContain("As of")
  })

  it("has no lane for a pool nobody can serve from, and says when there are none", async () => {
    const daemon = pools()
    show(daemon)
    await lane("Codex")
    act(() => daemon.update("c1", { status: "disabled", enabled: false }))
    await waitFor(() => expect(screen.queryByRole("region", { name: "Codex runway" })).toBeNull())
    act(() => {
      daemon.setLimits("a1", [])
      daemon.setLimits("a2", [])
    })
    await screen.findByText("No weekly limit windows to look ahead from yet.")
  })
})
