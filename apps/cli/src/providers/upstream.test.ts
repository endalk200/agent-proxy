import { createServer } from "node:net"

import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"

import { type ProxiedRequest, sendUpstream } from "./upstream.ts"

const messageBody = '{"model":"claude-opus-5-5"}'
const message: ProxiedRequest = {
  method: "POST",
  url: "/v1/messages",
  headers: Headers.fromInput({ "content-type": "application/json" }),
  body: new TextEncoder().encode(messageBody),
}
const models: ProxiedRequest = {
  method: "GET",
  url: "/backend-api/codex/models",
  headers: Headers.empty,
  body: new Uint8Array(),
}

/** Nothing listens on port 1, so a connection to it is refused. */
const refused = "http://127.0.0.1:1"

/**
 * The client the test runs on, noting when it makes each attempt; while
 * `refusing` says so, an attempt goes to a port that refuses the connection.
 */
const counting = (refusing: (attempt: number) => boolean) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const startedAt: Array<number> = []
    const client = HttpClient.transform(http, (sent, request) =>
      Effect.suspend(() => {
        startedAt.push(performance.now())
        return refusing(startedAt.length)
          ? http.execute(HttpClientRequest.setUrl(request, `${refused}${message.url}`))
          : sent
      }),
    )
    return { client, attempts: () => startedAt.length, startedAt }
  })

/** A provider that answers each request it is sent, keeping each body it received. */
const answering = Effect.gen(function* () {
  const received: Array<string> = []
  const provider = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          received.push(await request.text())
          return new Response("{}", { headers: { "content-type": "application/json" } })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  return { origin: `http://127.0.0.1:${provider.port}`, received }
})

/**
 * A provider that answers the first request on a connection and keeps it
 * open; a second request on that connection it receives, then stops taking
 * connections and resets this one unanswered, as a provider going away does.
 */
const droppingReused = Effect.gen(function* () {
  const received: Array<string> = []
  const provider = createServer((socket) => {
    socket.on("error", () => {})
    let requests = 0
    socket.on("data", (data) => {
      const line = data.toString().split("\r\n")[0] ?? ""
      if (!/^[A-Z]+ \//.test(line)) return
      received.push(line)
      requests += 1
      if (requests === 1) {
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\n{}")
      } else {
        provider.close()
        socket.resetAndDestroy()
      }
    })
  })
  const port = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<number>((resolve) => {
          provider.listen(0, "127.0.0.1", () => {
            const address = provider.address()
            resolve(typeof address === "object" && address !== null ? address.port : 0)
          })
        }),
    ),
    () => Effect.sync(() => provider.listening && provider.close()),
  )
  return { origin: `http://127.0.0.1:${port}`, received }
})

layer(FetchHttpClient.layer)("a request sent on to the provider", (it) => {
  it.effect("whose connection is refused is sent once more, a moment later, and answered", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const provider = yield* answering
        const { client, attempts, startedAt } = yield* counting((attempt) => attempt === 1)
        const response = yield* sendUpstream(
          client,
          "claude",
          provider.origin,
          message,
          message.headers,
        )
        expect(response.status).toBe(200)
        expect(attempts()).toBe(2)
        expect(provider.received).toEqual([messageBody])
        // 250 ms, less the timer's own slack.
        expect((startedAt[1] ?? 0) - (startedAt[0] ?? 0)).toBeGreaterThanOrEqual(240)
      }),
    ),
  )

  it.effect("whose connection is refused twice fails, saying why", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const { client, attempts } = yield* counting(() => true)
        const error = yield* sendUpstream(client, "claude", refused, message, message.headers).pipe(
          Effect.flip,
        )
        expect(error._tag).toBe("ProviderUnreachable")
        expect(error.code).toBe("ECONNREFUSED")
        expect(error.retried).toBe(true)
        expect(attempts()).toBe(2)
      }),
    ),
  )

  it.effect("that the provider received before the connection reset is not sent again", () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const provider = yield* droppingReused
        const { client, attempts } = yield* counting(() => false)
        const send = sendUpstream(client, "claude", provider.origin, message, message.headers)
        expect((yield* send).status).toBe(200)
        const error = yield* Effect.flip(send)
        expect(error._tag).toBe("ProviderUnreachable")
        expect(error.code).toBe("ECONNRESET")
        expect(error.retried).toBe(false)
        expect(attempts()).toBe(2)
        expect(provider.received).toEqual([
          "POST /v1/messages HTTP/1.1",
          "POST /v1/messages HTTP/1.1",
        ])
      }),
    ),
  )

  it.effect(
    "that Bun sent again itself after the provider received it is not sent a third time",
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          // Bun sends a GET that met a closed keep-alive connection again on a
          // new one; that one is refused, though the provider has the GET.
          const provider = yield* droppingReused
          const { client, attempts } = yield* counting(() => false)
          const send = sendUpstream(client, "codex", provider.origin, models, models.headers)
          expect((yield* send).status).toBe(200)
          const error = yield* Effect.flip(send)
          expect(error.code).toBe("ECONNREFUSED")
          expect(error.retried).toBe(false)
          expect(attempts()).toBe(2)
          expect(provider.received).toEqual([
            "GET /backend-api/codex/models HTTP/1.1",
            "GET /backend-api/codex/models HTTP/1.1",
          ])
        }),
      ),
  )

  it.effect(
    "whose TLS handshake fails is not sent again, as a TLS error may follow the request",
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          // A server that does not speak TLS, so the client's handshake fails.
          const plain = yield* answering
          const { client, attempts } = yield* counting(() => false)
          const error = yield* sendUpstream(
            client,
            "claude",
            plain.origin.replace("http:", "https:"),
            message,
            message.headers,
          ).pipe(Effect.flip)
          expect(error._tag).toBe("ProviderUnreachable")
          expect(error.code).toBe("EPROTO")
          expect(error.retried).toBe(false)
          expect(attempts()).toBe(1)
        }),
      ),
  )
})
