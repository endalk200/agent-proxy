import { Effect } from "effect"
import { type HttpRouter, HttpServerResponse } from "effect/http"

import type { Cooldown } from "../accounts/router.ts"
import { CodexApi } from "../providers/codex-api.ts"
import { coolingDownText, type ErrorKind, forward, untilText } from "./forward.ts"

/**
 * The proxy's Codex routes: what Codex (as a custom provider named "OpenAI"
 * whose base URL ends in `/backend-api/codex`) and opencode's OpenAI Responses
 * provider send, per spike #6.
 *
 * - `POST /backend-api/codex/responses` (streamed), `GET
 *   /backend-api/codex/models` (with `?client_version=`) and `POST
 *   /backend-api/codex/alpha/search` (standalone web search) go to the Codex
 *   backend as the highest-priority Active Codex account. Only responses
 *   are recorded as usage.
 * - `GET /backend-api/codex/responses`, the WebSocket upgrade Codex and
 *   opencode try first, is refused with 426, after which both fall back to
 *   HTTP.
 */

const openAiTypes: Readonly<Record<ErrorKind, string>> = {
  authentication: "invalid_request_error",
  invalid_request: "invalid_request_error",
  server: "server_error",
}

/** An error in the shape OpenAI's API returns, so Codex and opencode show its message. */
const openAiError = (status: number, kind: ErrorKind, message: string) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: {
        message,
        type: openAiTypes[kind],
        param: null,
        code: kind === "authentication" ? "invalid_api_key" : null,
      },
    },
    { status },
  )

/**
 * The Codex backend's own limit answer: a 429 whose error is
 * `usage_limit_reached` with `resets_at` (epoch seconds), which Codex shows
 * as the usage limit and when to try again.
 */
const codexCoolingDown = (cooldown: Cooldown, now: number, model: string | undefined) => {
  const resetsIn = Math.max(1, Math.ceil((cooldown.until - now) / 1000))
  return HttpServerResponse.jsonUnsafe(
    {
      error: {
        type: "usage_limit_reached",
        message: `agent-proxy: ${coolingDownText("codex", model)}. The first is available again at ${untilText(cooldown.until)}.`,
        resets_at: Math.ceil(cooldown.until / 1000),
        resets_in_seconds: resetsIn,
      },
    },
    { status: 429, headers: { "retry-after": String(resetsIn) } },
  )
}

const codex = {
  provider: "codex",
  upstream: CodexApi,
  error: openAiError,
  coolingDown: codexCoolingDown,
} as const

/** Responses spend usage, so they are recorded; listing models and searching are not. */
const toCodex = forward(codex, { recordsUsage: true })
const toCodexUnrecorded = forward(codex)

/** No WebSocket: the proxy serves the Responses API over HTTP only. */
const noWebSocket = openAiError(
  426,
  "invalid_request",
  "agent-proxy: WebSocket is not supported. Send the request over HTTP.",
)

/** Adds the routes to `router`. */
export const codexRoutes = (router: HttpRouter.HttpRouter) =>
  Effect.all([
    router.add("POST", "/backend-api/codex/responses", toCodex),
    router.add("GET", "/backend-api/codex/responses", noWebSocket),
    router.add("GET", "/backend-api/codex/models", toCodexUnrecorded),
    router.add("POST", "/backend-api/codex/alpha/search", toCodexUnrecorded),
  ])
