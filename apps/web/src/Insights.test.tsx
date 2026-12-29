import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { App } from "./App.tsx"
import { account, type FakeDaemon, fakeDaemon, usageRow } from "./test/fake-daemon.ts"
import { tableOf, textOf } from "./test/queries.ts"

// The Insights page at `/insights`, against a fake daemon API, found by ARIA
// role and name. The page's clock is pinned at 15:00 in Tokyo, the time zone
// tests run in.

const NOW = Date.parse("2026-12-17T06:00:00Z")
const HOUR = 3_600_000
const PROXY = "github.com/owner/agent-proxy"
const SITE = "github.com/owner/site"

beforeEach(() => {
  vi.setSystemTime(NOW)
  window.history.replaceState(null, "", "/insights")
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const show = (daemon: FakeDaemon, props: { charts?: number } = {}) =>
  render(
    <App
      fetch={daemon.fetch}
      openEvents={daemon.openEvents}
      reopenDelay={20}
      usageThrottle={{ kpis: 1000, charts: props.charts ?? 15_000 }}
    />,
  )

const oneAccount = () =>
  fakeDaemon({
    accounts: [account({ id: "a1", label: "Work" })],
    pools: [{ provider: "claude", newSessionsAccountId: "a1" }],
  })

/** Two projects and the most usage in neither; three efforts; skills in both projects. */
const withUsage = () => {
  const daemon = oneAccount()
  daemon.prices = {
    "claude-opus-5-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "gpt-5.4": { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  }
  const at = NOW - 2 * HOUR
  daemon.usage = [
    usageRow({ at, project: PROXY, effort: "high", agent: "main", tokens: { output: 3000 } }),
    usageRow({ at, project: PROXY, effort: "high", agent: "subagent", tokens: { output: 1000 } }),
    usageRow({
      at,
      provider: "codex",
      model: "gpt-5.4",
      project: SITE,
      effort: "high",
      agent: "main",
      tokens: { output: 1000 },
    }),
    // From before the daemon recorded what usage was for.
    usageRow({ at: at - 24 * HOUR, tokens: { output: 5000 } }),
  ]
  daemon.skillsCountedSince = Date.parse("2026-12-15T06:00:00Z")
  daemon.skillLoads = [
    { at, skill: "commit", project: PROXY },
    { at, skill: "commit", project: SITE },
    { at, skill: "review", project: PROXY },
  ]
  return daemon
}

const card = (name: string) => screen.findByRole("region", { name })
/** What card `name` says now: it shows before its answer comes, so poll it. */
const cardText = async (name: string) => (await card(name)).textContent
const table = async (name: string) => within(await card(name)).findByRole("table")
/** The Projects card as a table, which it does not open as. */
const projectsTable = async () => {
  fireEvent.click(within(await card("Projects")).getByRole("button", { name: "Table" }))
  return table("Projects")
}
const legend = async (title: string) =>
  within(await within(await card(title)).findByRole("list", { name: `${title} by tokens` }))
    .getAllByRole("listitem")
    .map(textOf)
const chooseProject = async (name: string) =>
  fireEvent.click(await within(await card("Projects")).findByRole("button", { name }))

describe("Insights", () => {
  it("sits beside the Dashboard, sharing its range", async () => {
    window.history.replaceState(null, "", "/?range=30d")
    const daemon = withUsage()
    show(daemon)
    const nav = await screen.findByRole("navigation", { name: "Dashboard" })
    fireEvent.click(within(nav).getByRole("link", { name: "Insights" }))

    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Insights")
    expect(`${location.pathname}${location.search}`).toBe("/insights?range=30d")
    expect(within(nav).getByRole("link", { name: "Insights" }).getAttribute("aria-current")).toBe(
      "page",
    )
    await legend("Projects")
    expect(daemon.usageCalls).toContain("breakdown?range=30d&tz=Asia%2FTokyo&by=project")
  })

  it("opens on a chart of the largest projects, the rest folded into Other and Unknown last", async () => {
    const daemon = oneAccount()
    daemon.usage = [
      ...Array.from({ length: 8 }, (_, i) =>
        usageRow({
          at: NOW - HOUR,
          project: `github.com/o/p${i}`,
          tokens: { output: 80 - i * 10 },
        }),
      ),
      usageRow({ at: NOW - HOUR, tokens: { output: 40 } }),
    ]
    show(daemon)
    expect(await legend("Projects")).toEqual([
      "p0 80 20%",
      "p1 70 18%",
      "p2 60 15%",
      "p3 50 13%",
      "Other (4) 100 25%",
      "Unknown 40 10%",
    ])
    expect(tableOf(await projectsTable())).toHaveLength(9)
  })

  it("shows usage by project, the most first and Unknown last", async () => {
    show(withUsage())
    expect(tableOf(await projectsTable())).toEqual([
      {
        Project: "agent-proxy",
        Requests: "2",
        Tokens: "4,000",
        "Equivalent cost": "$0.10",
        Share: "40.0%",
      },
      {
        Project: "site",
        Requests: "1",
        Tokens: "1,000",
        "Equivalent cost": "$0.01",
        Share: "10.0%",
      },
      {
        Project: "Unknown",
        Requests: "1",
        Tokens: "5,000",
        "Equivalent cost": "$0.13",
        Share: "50.0%",
      },
    ])
  })

  it("gives a project's whole identity on focus", async () => {
    show(withUsage())
    const site = await within(await card("Projects")).findByRole("button", { name: "site" })
    site.focus()
    expect(await screen.findByText(SITE)).toBeDefined()
  })

  it("tells projects that share a name apart by their owner", async () => {
    const daemon = oneAccount()
    daemon.usage = [
      usageRow({ at: NOW - HOUR, project: "github.com/one/site", tokens: { output: 2 } }),
      usageRow({ at: NOW - HOUR, project: "github.com/two/site", tokens: { output: 1 } }),
      usageRow({ at: NOW - HOUR, project: "/work/notes", tokens: { output: 1 } }),
    ]
    show(daemon)
    expect(tableOf(await projectsTable()).map((row) => row["Project"])).toEqual([
      "one/site",
      "two/site",
      "notes",
    ])
  })

  it("shows effort per provider, main agent against subagents, and skill loads", async () => {
    show(withUsage())
    expect(await legend("Effort")).toEqual([
      "Claude high 4,000 40%",
      "Codex high 1,000 10%",
      "Unknown 5,000 50%",
    ])
    expect(await legend("Agents")).toEqual([
      "Main agent 4,000 40%",
      "Subagents 1,000 10%",
      "Unknown 5,000 50%",
    ])
    expect(tableOf(await table("Skill loads"))).toEqual([
      { Skill: "commit", Loads: "2" },
      { Skill: "review", Loads: "1" },
    ])
    await expect
      .poll(() => cardText("Skill loads"))
      .toContain("Counted since Dec 15. Codex counts may be low")
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull()
  })

  it("narrows every card to a chosen project, adds its models, and keeps it in the address", async () => {
    show(withUsage())
    await chooseProject("agent-proxy")

    expect(location.search).toBe(`?project=${encodeURIComponent(PROXY)}`)
    await waitFor(async () => expect(await legend("Effort")).toEqual(["Claude high 4,000 100%"]))
    expect(await legend("Models")).toEqual(["claude-opus-5-5 4,000 100%"])
    expect(await legend("Agents")).toEqual(["Main agent 3,000 75%", "Subagents 1,000 25%"])
    await waitFor(async () =>
      expect(tableOf(await table("Skill loads"))).toEqual([
        { Skill: "commit", Loads: "1" },
        { Skill: "review", Loads: "1" },
      ]),
    )
    expect(textOf(await card("Effort"))).toContain("the last 7 days, in agent-proxy")

    // Every project stays listed, to move straight to another.
    expect(await legend("Projects")).toHaveLength(3)
    const projects = await card("Projects")
    const pressed = (name: string) =>
      within(projects).getByRole("button", { name }).getAttribute("aria-pressed")
    expect(pressed("agent-proxy")).toBe("true")
    expect(pressed("site")).toBe("false")
    await chooseProject("site")
    await waitFor(async () => expect(await legend("Models")).toEqual(["gpt-5.4 1,000 100%"]))

    fireEvent.click(screen.getByRole("button", { name: "Show every project" }))
    expect(location.search).toBe("")
    await waitFor(async () => expect(await legend("Effort")).toHaveLength(3))
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull()
  })

  it("shows no other project's numbers when a chosen one's cannot be read", async () => {
    const daemon = withUsage()
    const answer = daemon.fetch
    const failing: typeof fetch = (input, init) =>
      String(input instanceof Request ? input.url : input).includes(
        "project=github.com%2Fowner%2Fsite",
      )
        ? Promise.resolve(Response.json({ error: "Could not read it." }, { status: 500 }))
        : answer(input, init)
    show({ ...daemon, fetch: failing })
    await chooseProject("agent-proxy")
    await waitFor(async () => expect(await legend("Models")).toHaveLength(1))
    await chooseProject("site")
    for (const name of ["Models", "Effort", "Agents", "Skill loads"]) {
      // oxlint-disable-next-line no-await-in-loop -- each card in turn
      const region = await card(name)
      // oxlint-disable-next-line no-await-in-loop -- as above
      await within(region).findByText("Usage isn't available. Could not read it.")
    }
  })

  it("opens on the project and range in the address, even one with nothing in the range", async () => {
    window.history.replaceState(null, "", "/insights?range=6h&project=github.com%2Fowner%2Fold")
    const daemon = withUsage()
    show(daemon)
    await screen.findByText("old")
    await expect
      .poll(() => cardText("Effort"))
      .toContain("No requests in the last 6 hours, in old.")
    await expect
      .poll(() => cardText("Skill loads"))
      .toContain("No skill loads in the last 6 hours, in old.")
    expect(daemon.usageCalls).toContain(
      "skills?range=6h&tz=Asia%2FTokyo&project=github.com%2Fowner%2Fold",
    )
  })

  it("narrows to the usage of no known project too", async () => {
    show(withUsage())
    await chooseProject("Unknown")
    expect(location.search).toBe("?project=unknown")
    await waitFor(async () => expect(await legend("Effort")).toEqual(["Unknown 5,000 100%"]))
  })

  it("shows the six most loaded skills, and the rest when asked", async () => {
    const daemon = oneAccount()
    daemon.skillLoads = Array.from({ length: 12 }, (_, i) =>
      Array.from({ length: 12 - i }, () => ({ at: NOW - HOUR, skill: `skill-${i}` })),
    ).flat()
    show(daemon)
    expect(tableOf(await table("Skill loads"))).toHaveLength(6)
    fireEvent.click(screen.getByRole("button", { name: "Show 6 more" }))
    expect(tableOf(await table("Skill loads")).at(-1)).toEqual({ Skill: "skill-11", Loads: "1" })
  })

  it("says there is nothing yet when all time holds nothing", async () => {
    window.history.replaceState(null, "", "/insights?range=lifetime")
    show(oneAccount())
    await expect.poll(() => cardText("Projects")).toContain("No requests yet.")
    await expect.poll(() => cardText("Skill loads")).toContain("No skill loads yet.")
  })

  it("says when there is nothing yet, and why when usage is not recorded", async () => {
    show(oneAccount())
    await expect.poll(() => cardText("Projects")).toContain("No requests in the last 7 days.")
    await expect.poll(() => cardText("Skill loads")).toContain("No skill loads in the last 7 days.")
    cleanup()

    const broken = withUsage()
    const reason = "Usage is not recorded: the file could not be opened."
    const answer = broken.fetch
    const failing: typeof fetch = (input, init) =>
      String(input instanceof Request ? input.url : input).includes("/api/usage/")
        ? Promise.resolve(Response.json({ error: reason }, { status: 500 }))
        : answer(input, init)
    show({ ...broken, fetch: failing })
    for (const name of ["Projects", "Effort", "Agents", "Skill loads"]) {
      // oxlint-disable-next-line no-await-in-loop -- each card in turn
      const region = await card(name)
      // oxlint-disable-next-line no-await-in-loop -- as above
      await within(region).findByText(`Usage isn't available. ${reason}`)
    }
  })

  it("follows requests as they finish", async () => {
    const daemon = withUsage()
    show(daemon, { charts: 50 })
    await projectsTable()
    daemon.record(usageRow({ at: NOW, project: SITE, tokens: { output: 9000 } }))
    await waitFor(async () =>
      expect(tableOf(await table("Projects"))[0]).toMatchObject({ Project: "site", Tokens: "10K" }),
    )
  })
})
