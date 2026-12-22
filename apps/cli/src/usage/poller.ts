import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Semaphore,
  Stream,
} from "effect"

import type { Account, Credentials, Provider } from "../accounts/account.ts"
import { CredentialKeeper } from "../accounts/keeper.ts"
import { Router } from "../accounts/router.ts"
import { AccountStore } from "../accounts/store.ts"
import { AccountEvents } from "../daemon/account-events.ts"
import { ClaudeApi } from "../providers/claude-api.ts"
import { CodexApi } from "../providers/codex-api.ts"
import type { UpstreamApi } from "../providers/upstream.ts"
import { LimitWindows } from "./limit-windows.ts"

/**
 * Keeps idle accounts' limit windows current by reading each provider's
 * usage endpoint as the account: once for every account the daemon has not
 * read yet (all of them at startup, and each one added later), every 30
 * minutes, once just after any known window resets, and whenever the owner
 * asks.
 *
 * - Reads go one account at a time across the whole daemon: reading several
 *   accounts at once is what got CLIProxyAPI's users HTTP 429s.
 * - A provider that answers 429 is not read again until its `Retry-After`
 *   passes, an hour at most.
 * - Accounts that need sign-in or are disabled are skipped, except that a
 *   disabled account is read right after the owner redeems one of its
 *   limit resets.
 * - A read that shows room in a window an account is cooling down for ends
 *   that cooldown.
 * - A read that fails leaves the last-known windows as they were, with their
 *   old "as of"; it is logged, never surfaced as an error.
 */

/** How often every account is read. */
const EVERY_MS = Duration.toMillis(Duration.minutes(30))

/** How long after a window resets its account is read again, so the provider has moved on. */
const AFTER_RESET_MS = Duration.toMillis(Duration.minutes(1))

/** True when `account` can be read: it is enabled and signed in. */
const servable = (account: Account) => account.enabled && !account.needsSignIn

/** The longest a provider's `Retry-After` keeps the daemon from reading it. */
const MAX_RETRY_AFTER_MS = Duration.toMillis(Duration.hours(1))

export class LimitPoller extends Context.Service<
  LimitPoller,
  {
    /** Reads one account or all. For a deferred single read, returns the wait in milliseconds. */
    readonly refresh: (accountId?: string) => Effect.Effect<number | undefined>
    /** Queue an out-of-band check, coalescing request failures for five minutes. */
    readonly recheck: (accountId: string, signedIn?: boolean) => Effect.Effect<void>
    /**
     * Reads `account`'s windows and limit resets now, outside the schedule,
     * even when it is disabled, as after the owner redeemed one of its limit
     * resets. A provider's 429 wait still holds.
     */
    readonly readNow: (account: Account) => Effect.Effect<void>
  }
>()("agent-proxy/LimitPoller") {
  static readonly layer = Layer.effect(
    LimitPoller,
    Effect.gen(function* () {
      const store = yield* AccountStore
      const keeper = yield* CredentialKeeper
      const limits = yield* LimitWindows
      const router = yield* Router
      const apis: Readonly<Record<Provider, UpstreamApi>> = {
        claude: yield* ClaudeApi,
        codex: yield* CodexApi,
      }
      const reading = yield* Semaphore.make(1)
      /** When each provider may be read again after a 429. */
      const busyUntil: Record<Provider, number> = { claude: 0, codex: 0 }
      /** When each account was last read, or skipped for needing sign-in or being disabled. */
      const lastRead = new Map<string, number>()
      // A bare Claude 403 is inconclusive. Check once before the next normal
      // pass, without dropping the account or creating a tight retry loop.
      const recheckAt = new Map<string, number>()
      const requestedAt = new Map<string, number>()
      const wake = yield* Queue.sliding<void>(1)
      const recheck = Effect.fnUntraced(function* (id: string, signedIn = false) {
        const now = yield* Clock.currentTimeMillis
        if (
          !signedIn &&
          (recheckAt.has(id) || now - (requestedAt.get(id) ?? -Infinity) < 5 * 60_000)
        )
          return
        requestedAt.set(id, now)
        recheckAt.set(id, now)
        yield* Queue.offer(wake, undefined)
      })

      const accounts = store.list.pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not list accounts to read their limit windows").pipe(
            Effect.annotateLogs({ cause: error.message }),
            Effect.as<ReadonlyArray<Account>>([]),
          ),
        ),
      )

      /**
       * Reads `account`'s windows from its provider's usage endpoint, one
       * account at a time; `evenDisabled` reads a disabled one too.
       */
      const read = (account: Account, evenDisabled = false) =>
        reading.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            if (account.needsSignIn || (!account.enabled && !evenDisabled)) {
              lastRead.set(account.id, now)
              return
            }
            if (busyUntil[account.provider] > now) return busyUntil[account.provider] - now
            const rechecking = recheckAt.delete(account.id)
            lastRead.set(account.id, now)
            const credentials = yield* keeper
              .credentialsFor(account)
              .pipe(Effect.orElseSucceed(() => Option.none<Credentials>()))
            if (Option.isNone(credentials)) return
            const result = yield* apis[account.provider].readWindows(
              account,
              credentials.value.accessToken,
              now,
            )
            const at = yield* Clock.currentTimeMillis
            switch (result._tag) {
              case "Read":
                yield* limits.observe(account.id, result.windows, "endpoint", at, {
                  complete: true,
                  resets: result.resets,
                })
                yield* router.windowsRead(account, now)
                if (account.subscriptionUnavailable && result.windows.length > 0) {
                  yield* store.setSubscriptionUnavailable(account, false)
                }
                return
              case "SubscriptionUnavailable":
                if (!account.subscriptionUnavailable) {
                  yield* Effect.logWarning("subscription unavailable").pipe(
                    Effect.annotateLogs({ account: account.id, source: "limits", status: 403 }),
                  )
                  yield* store.setSubscriptionUnavailable(account, true)
                }
                return
              case "Busy":
                busyUntil[account.provider] = at + Math.min(MAX_RETRY_AFTER_MS, result.retryAfterMs)
                yield* Effect.logWarning(
                  "provider asked to wait before reading limit windows again",
                ).pipe(
                  Effect.annotateLogs({
                    provider: account.provider,
                    until: DateTime.formatIso(DateTime.makeUnsafe(busyUntil[account.provider])),
                  }),
                )
                return busyUntil[account.provider] - at
              case "Failed":
                if (account.provider === "claude" && result.status === 403 && !rechecking) {
                  recheckAt.set(account.id, at + 5 * 60_000)
                  yield* Queue.offer(wake, undefined)
                }
                yield* Effect.logWarning("could not read limit windows").pipe(
                  Effect.annotateLogs({ account: account.id, reason: result.reason }),
                )
                return
            }
          }),
        )

      const refresh = (accountId?: string) =>
        Effect.flatMap(accounts, (all) =>
          Effect.forEach(
            all.filter((account) => accountId === undefined || account.id === accountId),
            (account) => read(account),
          ).pipe(Effect.map((waits) => (accountId === undefined ? undefined : waits[0]))),
        )

      /**
       * When `account` is next due a read on its own: now when it has never
       * been read, else just after the first known window that resets after
       * its last read, and never before its provider's `Retry-After` passes.
       */
      const dueAt = (account: Account): number | undefined => {
        const last = lastRead.get(account.id)
        if (last === undefined) return busyUntil[account.provider]
        if (!servable(account)) return undefined
        const resets = limits
          .known(account.id)
          .filter((window) => window.resetsAt > last)
          .map((window) => window.resetsAt + AFTER_RESET_MS)
        const checkAt = recheckAt.get(account.id)
        if (checkAt !== undefined) resets.push(checkAt)
        return resets.length === 0
          ? undefined
          : Math.max(Math.min(...resets), busyUntil[account.provider])
      }

      // A window observed may reset sooner than the wait, and an account
      // added has never been read: either wakes the wait early. Wakes that
      // come while a pass runs fold into one more pass.
      const nextChange = yield* limits.subscribe
      yield* nextChange.pipe(
        Effect.andThen(Queue.offer(wake, undefined)),
        Effect.forever,
        Effect.forkScoped,
      )
      const { feed } = yield* AccountEvents
      yield* feed.pipe(
        Stream.filter((event) => event.type === "added"),
        Stream.runForEach(() => Queue.offer(wake, undefined)),
        // A stream that ends, having fallen behind, is joined again.
        Effect.forever,
        Effect.forkScoped,
      )
      const started = yield* Clock.currentTimeMillis
      let everyoneAt = started + EVERY_MS

      yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (now >= everyoneAt) {
          everyoneAt = now + EVERY_MS
          yield* refresh()
        }
        const all = yield* accounts
        const due = all.filter((account) => (dueAt(account) ?? Infinity) <= now)
        yield* Effect.forEach(due, (account) => read(account), { discard: true })
        const after = yield* Clock.currentTimeMillis
        // A deadline the pass ran past is due at once, not dropped.
        const nextAt = Math.min(everyoneAt, ...all.map((account) => dueAt(account) ?? Infinity))
        yield* Effect.timeoutOrElse(Queue.take(wake), {
          duration: Math.max(0, nextAt - after),
          orElse: () => Effect.void,
        })
      }).pipe(Effect.forever, Effect.forkScoped)

      return LimitPoller.of({
        refresh,
        recheck,
        readNow: (account) => read(account, true).pipe(Effect.asVoid),
      })
    }),
  )
}
