import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { App } from "./App.tsx"
import { account, type FakeDaemon, fakeDaemon } from "./test/fake-daemon.ts"

// An update restarts the daemon with a new dashboard build while the old one
// is still open in a tab. The page notices by the assets the daemon's
// `index.html` names: a tab out of sight reloads, one in view offers to.

const assets = (hash: string) =>
  `<script type="module" src="/assets/index-${hash}.js"></script><link rel="stylesheet" href="/assets/index-${hash}.css">`

let visibility: DocumentVisibilityState
let reload: ReturnType<typeof vi.fn<() => void>>

beforeEach(() => {
  window.history.replaceState(null, "", "/accounts")
  // The page as the daemon served it: build `old`.
  document.head.innerHTML = assets("old")
  visibility = "visible"
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility)
  reload = vi.fn<() => void>()
  vi.spyOn(window.location, "reload").mockImplementation(reload)
})

afterEach(() => {
  cleanup()
  document.head.innerHTML = ""
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

const oneAccount = () =>
  fakeDaemon({
    accounts: [account({ id: "a1", label: "Work" })],
    pools: [{ provider: "claude", newSessionsAccountId: "a1" }],
  })

const show = async (daemon: FakeDaemon) => {
  render(
    <App
      fetch={daemon.fetch}
      openEvents={daemon.openEvents}
      checkInterval={60_000}
      reopenDelay={20}
    />,
  )
  await screen.findByRole("table", { name: "Claude accounts" })
}

/** Restarts `daemon` as an update does, now serving build `hash`. */
const update = async (daemon: FakeDaemon, hash: string) => {
  daemon.reachable = false
  await screen.findByText(/Can't reach the daemon/)
  daemon.page = assets(hash)
  daemon.restart()
  daemon.reachable = true
  await waitFor(() => expect(screen.queryByText(/Can't reach the daemon/)).toBeNull())
}

const setVisibility = (state: DocumentVisibilityState) => {
  visibility = state
  document.dispatchEvent(new Event("visibilitychange"))
}

/** Waits until `daemon` has served its page `count` times, and the page has read the last. */
const served = async (daemon: FakeDaemon, count: number) => {
  await waitFor(() => expect(daemon.pageLoads).toBe(count))
  await new Promise((resolve) => setTimeout(resolve, 20))
}

const notice = () =>
  within(screen.getByRole("region", { name: "Notifications" })).queryByRole("dialog", {
    name: "agent-proxy was updated",
  })

describe("a new dashboard build", () => {
  it("offers a reload when the daemon restarts with one while the page is in view", async () => {
    const daemon = oneAccount()
    daemon.page = assets("old")
    await show(daemon)
    await served(daemon, 1)
    expect(notice()).toBeNull()

    await update(daemon, "new")
    await waitFor(() => expect(notice()).not.toBeNull())
    expect(reload).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("offers a reload when the browser opened an old copy of the page", async () => {
    const daemon = oneAccount()
    daemon.page = assets("new")
    await show(daemon)
    await waitFor(() => expect(notice()).not.toBeNull())
  })

  it("reloads by itself when the page is out of sight", async () => {
    const daemon = oneAccount()
    daemon.page = assets("old")
    await show(daemon)
    await served(daemon, 1)
    setVisibility("hidden")
    await served(daemon, 2)
    expect(reload).not.toHaveBeenCalled()

    await update(daemon, "new")
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(notice()).toBeNull()
  })

  it("reloads once the page goes out of sight after offering to", async () => {
    const daemon = oneAccount()
    daemon.page = assets("new")
    await show(daemon)
    await waitFor(() => expect(notice()).not.toBeNull())
    setVisibility("hidden")
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  describe("while the owner is in the middle of something", () => {
    const busy: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      [
        "a sign-in dialog",
        async () => {
          fireEvent.click(screen.getByRole("button", { name: "Add account" }))
          await screen.findByRole("dialog", { name: "Add an account" })
        },
      ],
      [
        "an account's details",
        async () => {
          fireEvent.click(screen.getByText("Work", { selector: "td *" }))
          await screen.findByRole("dialog", { name: "Work" })
        },
      ],
      [
        "a custom range not yet applied",
        async () => {
          fireEvent.click(screen.getByRole("link", { name: "Dashboard" }))
          fireEvent.click(await screen.findByRole("button", { name: "Custom" }))
          await screen.findByRole("dialog", { name: "Custom range" })
          screen.getByRole("button", { name: "Apply" }).focus()
        },
      ],
      [
        "a field with focus",
        () => {
          const field = document.body.appendChild(document.createElement("input"))
          field.focus()
          return Promise.resolve()
        },
      ],
    ]

    it.each(busy)(
      "keeps %s through an update out of sight, and offers a reload",
      async (_, start) => {
        const daemon = oneAccount()
        daemon.page = assets("old")
        await show(daemon)
        await served(daemon, 1)
        await start()
        setVisibility("hidden")
        await served(daemon, 2)

        await update(daemon, "new")
        await served(daemon, 3)
        expect(reload).not.toHaveBeenCalled()
        setVisibility("visible")
        await waitFor(() => expect(notice()).not.toBeNull())
      },
    )
  })

  it("stays quiet when the daemon restarts with the same build, or serves no build", async () => {
    const daemon = oneAccount()
    daemon.page = assets("old")
    await show(daemon)
    await served(daemon, 1)
    await update(daemon, "old")
    await served(daemon, 2)
    daemon.page = undefined
    setVisibility("hidden")
    await served(daemon, 3)
    expect(notice()).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })
})
