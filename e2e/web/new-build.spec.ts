import { expect, test } from "@playwright/test"

import { type SandboxDaemon, startSandboxDaemon } from "../support/sandbox-daemon.ts"

// A dashboard from before an update, in the daemon that now serves a newer
// build: it offers a reload, and reloading brings the daemon's own build.

let daemon: SandboxDaemon

test.beforeEach(async () => {
  daemon = await startSandboxDaemon()
})

test.afterEach(async () => {
  await daemon.dispose()
})

test("a page from an older build offers a reload into the daemon's build", async ({ page }) => {
  // The first load gets a page naming a stylesheet of another build, as an
  // older page does; everything after comes from the daemon as it is.
  await page.route(
    "**/accounts?range=30d",
    async (route) => {
      const response = await route.fetch()
      const body = (await response.text()).replace(/index-[\w-]+\.css/, "index-older.css")
      await route.fulfill({ response, body })
    },
    { times: 1 },
  )
  const url = new URL("/accounts?range=30d", daemon.address).href
  await page.goto(url)

  const notice = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("dialog", { name: "agent-proxy was updated" })
  await expect(notice).toBeVisible()

  const checked = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/" && response.ok(),
  )
  await notice.getByRole("button", { name: "Reload" }).click()
  await checked
  await expect(page.getByRole("heading", { name: "Accounts", level: 1 })).toBeVisible()
  await expect(notice).toHaveCount(0)
  expect(page.url()).toBe(url)
})
