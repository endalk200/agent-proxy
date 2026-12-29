import { expect, test } from "@playwright/test"

import { type FakeProviders, startFakeProviders } from "../support/fake-providers.ts"
import { type SandboxDaemon, startSandboxDaemon } from "../support/sandbox-daemon.ts"

// Insights as the built daemon serves it, over requests a client sent through
// it to fake providers.

let providers: FakeProviders
let daemon: SandboxDaemon

test.beforeEach(async () => {
  providers = await startFakeProviders()
  daemon = await startSandboxDaemon({
    env: { AGENT_PROXY_PROVIDER_ENDPOINTS: providers.endpoints },
  })
  await daemon.seed({
    id: "aa01",
    label: "Work",
    email: "me@work.example",
    plan: "Max 20x",
    priority: 1,
  })
})

test.afterEach(async () => {
  await daemon.dispose()
  await providers.close()
})

/** Sends a message as Claude Code does: `skill` typed, in a session that started in `folder`. */
const send = async (key: string, session: string, folder: string, skill: string) => {
  const response = await fetch(`${daemon.address}/v1/messages?beta=true`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.358 (external, cli)",
      "x-api-key": key,
      "x-claude-code-session-id": session,
    },
    body: JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 64,
      stream: true,
      output_config: { effort: "high" },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `<command-name>/${skill}</command-name>` },
            { type: "text", text: `Base directory for this skill: /skills/${skill}` },
          ],
        },
        {
          role: "system",
          content: `# Environment\n - Primary working directory: ${folder}\n`,
        },
      ],
    }),
  })
  expect(response.status).toBe(200)
  await response.text()
}

test("proxied requests appear by project, and choosing one narrows the page to it", async ({
  page,
}) => {
  const key = (await daemon.agentProxy(["key"])).trim()
  await send(key, "s1", "/elsewhere/tool", "commit")
  await send(key, "s2", "/elsewhere/site", "review")

  await page.goto(new URL("/", daemon.address).href)
  await page
    .getByRole("navigation", { name: "Dashboard" })
    .getByRole("link", { name: "Insights" })
    .click()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Insights")
  const projects = page.getByRole("region", { name: "Projects" })
  await expect(projects.getByRole("button", { name: "tool" })).toBeVisible()
  await expect(projects.getByRole("button", { name: "site" })).toBeVisible()
  const skills = page.getByRole("table", { name: "Skill loads" })
  await expect(skills).toContainText("commit")
  await expect(skills).toContainText("review")

  await projects.getByRole("button", { name: "tool" }).click()
  await expect(page).toHaveURL(/\/insights\?project=%2Felsewhere%2Ftool$/)
  await expect(page.getByRole("region", { name: "Models" })).toContainText("claude-opus-5-5")
  await expect(skills).not.toContainText("review")
  await expect(skills).toContainText("commit")

  await page.reload()
  await expect(page.getByText("Showing only tool")).toBeVisible()
  await page.getByRole("button", { name: "Show every project" }).click()
  await expect(skills).toContainText("review")
})
