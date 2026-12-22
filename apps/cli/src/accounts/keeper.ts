import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Queue, Semaphore } from "effect"

import { ClaudeTokens } from "../providers/claude.ts"
import { CodexTokens } from "../providers/codex.ts"
import type { RefreshError, TokenAdapter } from "../providers/provider.ts"
import type { Account, Credentials, Provider } from "./account.ts"
import { AccountStore, type AccountStoreError } from "./store.ts"

/**
 * The credential keeper: keeps every account's tokens fresh, and flags an
 * account Needs sign-in when they cannot be kept fresh.
 *
 * Refresh tokens are single-use, so every refresh follows the same rules:
 *
 * - At most one refresh per account runs at a time; callers that wanted one
 *   meanwhile get its result.
 * - A new token pair is stored before anything uses it. One that cannot be
 *   stored, as on a full disk, is held in memory and used all the same: the
 *   pair in the file is already spent. Storing it is tried again at every
 *   check and request until it succeeds.
 * - A refresh that did not happen, or whose outcome is unknown (the
 *   connection failed, timed out, or a gateway answered), is tried again
 *   later with the same refresh token, and the token in hand serves
 *   meanwhile. Once that token no longer serves, the retry comes within
 *   seconds of being wanted, so an account is back as soon as the network is,
 *   as when a laptop wakes. Retrying never costs more than giving up: if the provider did
 *   spend the token, it refuses the retry, and the account goes to Needs
 *   sign-in as it would have anyway; if it did not, the retry just works.
 *   A daemon stopped mid-refresh is the same case: it refreshes again.
 * - A refresh the provider refuses for good flags the account Needs sign-in.
 *   Signing in again clears the flag.
 *
 * A refresh runs in the keeper's own fiber, so a request that wanted it and
 * then went away never cuts it short.
 */

/** How often the keeper looks for accounts due a refresh. */
const CHECK_EVERY = "1 minute"

/** How long the keeper waits before retrying a refresh that did not happen. */
const RETRY_AFTER_MS = Duration.toMillis(Duration.minutes(5))

/** How long it waits when the token in hand has expired or was rejected, so nothing serves meanwhile. */
const RETRY_UNSERVED_AFTER_MS = Duration.toMillis(Duration.seconds(10))

/** A token pair not stored yet, and the refresh token in the account's file that it was exchanged for. */
interface UnsavedPair {
  readonly credentials: Credentials
  readonly replaces: string
}

const expiresAtMillis = (credentials: Credentials) => Date.parse(credentials.expiresAt)

export class CredentialKeeper extends Context.Service<
  CredentialKeeper,
  {
    /**
     * Credentials to call the provider with as `account`: its current ones,
     * refreshed first when they are due. None when the account cannot serve,
     * because it needs sign-in (perhaps from this very refresh) or is gone.
     */
    readonly credentialsFor: (
      account: Account,
    ) => Effect.Effect<Option.Option<Credentials>, AccountStoreError>
    /**
     * Credentials to retry with after the provider rejected `accessToken` for
     * `account`: refreshed once, unless another caller already replaced that
     * token. Returns the same token when no refresh was possible, and none
     * when the account cannot serve.
     */
    readonly credentialsAfterRejection: (
      account: Account,
      accessToken: string,
    ) => Effect.Effect<Option.Option<Credentials>, AccountStoreError>
  }
>()("agent-proxy/CredentialKeeper") {
  /** The keeper, checking the store's accounts until its scope closes. */
  static readonly layer = Layer.effect(
    CredentialKeeper,
    Effect.gen(function* () {
      const store = yield* AccountStore
      const adapters: Readonly<Record<Provider, TokenAdapter>> = {
        claude: yield* ClaudeTokens,
        codex: yield* CodexTokens,
      }
      const scope = yield* Effect.scope
      const locks = new Map<string, Semaphore.Semaphore>()
      /** Accounts whose last refresh did not happen, and when it ended. */
      const failedAt = new Map<string, number>()
      /** Token pairs that could not be stored, by account id. */
      const unsaved = new Map<string, UnsavedPair>()

      const lockFor = (id: string) => {
        const existing = locks.get(id)
        if (existing !== undefined) return existing
        const lock = Semaphore.makeUnsafe(1)
        locks.set(id, lock)
        return lock
      }

      const isDue = (account: Account, now: number) =>
        now >=
        expiresAtMillis(account.credentials) -
          Duration.toMillis(adapters[account.provider].refreshLead)

      /**
       * Stores `pair` as `account`'s, unless its file no longer holds the
       * refresh token the pair replaces, as after a new sign-in. Returns the
       * account as it stands then: with the pair, stored or not.
       */
      const save = Effect.fnUntraced(function* (account: Account, pair: UnsavedPair) {
        const stored = yield* Effect.result(
          store.updateCredentials(account.id, (current) =>
            current.credentials.refreshToken === pair.replaces
              ? { credentials: pair.credentials, needsSignIn: false }
              : undefined,
          ),
        )
        if (stored._tag === "Success") {
          unsaved.delete(account.id)
          return stored.success
        }
        if (!unsaved.has(account.id)) {
          const { cause, message } = stored.failure
          yield* Effect.logWarning("could not store refreshed tokens; will retry").pipe(
            Effect.annotateLogs({ cause: cause instanceof Error ? cause.message : message }),
          )
        }
        unsaved.set(account.id, pair)
        return Option.some<Account>({ ...account, credentials: pair.credentials })
      })

      /** Refreshes `account`'s tokens once and stores the outcome. */
      const refresh = Effect.fnUntraced(function* (account: Account) {
        const adapter = adapters[account.provider]
        const sent = account.credentials.refreshToken
        /** The refresh token in the account's file, older than the one sent when that is not stored yet. */
        const filed = unsaved.get(account.id)?.replaces ?? sent
        const outcome = yield* Effect.result(adapter.refresh(sent))
        if (outcome._tag === "Success") {
          failedAt.delete(account.id)
          const stored = yield* save(account, { credentials: outcome.success, replaces: filed })
          yield* Effect.logInfo("account tokens refreshed")
          return stored
        }
        return yield* failed(account, filed, outcome.failure)
      })

      const failed = Effect.fnUntraced(function* (
        account: Account,
        filed: string,
        error: RefreshError,
      ) {
        if (error._tag !== "RefreshRejected") {
          // From now, not from when it was sent: one that took its whole
          // timeout must not be retried at once by every request behind it.
          failedAt.set(account.id, yield* Clock.currentTimeMillis)
          yield* Effect.logWarning("account tokens not refreshed; will retry").pipe(
            Effect.annotateLogs({ reason: error.reason }),
          )
          // The owner may have removed the account or signed in again meanwhile.
          const stored = yield* store.updateCredentials(account.id, () => undefined)
          return Option.map(stored, (current) =>
            current.credentials.refreshToken === filed ? account : current,
          )
        }
        yield* Effect.logWarning("account needs sign-in").pipe(
          Effect.annotateLogs({ reason: `The refresh was refused: ${error.reason}` }),
        )
        return yield* store.updateCredentials(account.id, (current) =>
          current.credentials.refreshToken === filed
            ? { credentials: account.credentials, needsSignIn: true }
            : undefined,
        )
      })

      /**
       * The account's credentials once a refresh has run if `wanted` says the
       * stored account still needs one: one refresh per account at a time,
       * run in the keeper's scope. `rejected` when the provider turned down
       * the token in hand.
       */
      const refreshIf = (
        id: string,
        wanted: (account: Account) => boolean,
        { rejected }: { readonly rejected: boolean } = { rejected: false },
      ) =>
        lockFor(id)
          .withPermit(
            Effect.gen(function* () {
              const listed = (yield* store.list).find((candidate) => candidate.id === id)
              if (listed === undefined || listed.needsSignIn) return Option.none<Account>()
              const pair = unsaved.get(id)
              const held = pair === undefined ? Option.some(listed) : yield* save(listed, pair)
              if (Option.isNone(held) || held.value.needsSignIn) return Option.none<Account>()
              const account = held.value
              if (!wanted(account)) return Option.some(account)
              const now = yield* Clock.currentTimeMillis
              const last = failedAt.get(id)
              const unserved = rejected || now >= expiresAtMillis(account.credentials)
              const wait = unserved ? RETRY_UNSERVED_AFTER_MS : RETRY_AFTER_MS
              if (last !== undefined && now < last + wait) return Option.some(account)
              return yield* refresh(account)
            }).pipe(Effect.annotateLogs({ account: id })),
          )
          .pipe(
            Effect.forkIn(scope),
            Effect.flatMap(Fiber.join),
            Effect.map(
              Option.flatMap((account) =>
                account.needsSignIn ? Option.none() : Option.some(account.credentials),
              ),
            ),
          )

      const credentialsFor = Effect.fn("CredentialKeeper.credentialsFor")(function* (
        account: Account,
      ) {
        const now = yield* Clock.currentTimeMillis
        // A pair not stored yet is newer than the one `account` was read with.
        if (!unsaved.has(account.id) && !isDue(account, now)) {
          return Option.some(account.credentials)
        }
        return yield* refreshIf(account.id, (current) => isDue(current, now))
      })

      const credentialsAfterRejection = Effect.fn("CredentialKeeper.credentialsAfterRejection")(
        function* (account: Account, accessToken: string) {
          return yield* refreshIf(
            account.id,
            (current) => current.credentials.accessToken === accessToken,
            { rejected: true },
          )
        },
      )

      /** Refreshes every account that is due, and stores every pair that is not, one after another. */
      const check = Effect.gen(function* () {
        const accounts = yield* store.list
        const now = yield* Clock.currentTimeMillis
        for (const id of unsaved.keys()) {
          if (accounts.some((account) => account.id === id)) continue
          // Missing from the list as it was removed, or as its file cannot be read now.
          if (Option.isNone(yield* store.updateCredentials(id, () => undefined))) unsaved.delete(id)
        }
        for (const account of accounts) {
          if (account.needsSignIn) continue
          if (!unsaved.has(account.id) && !isDue(account, now)) continue
          yield* refreshIf(account.id, (current) => isDue(current, now))
        }
      }).pipe(Effect.ignore({ log: "Error", message: "could not check accounts for refresh" }))

      // A ticker asks for a check every minute, and a checker runs one check
      // per ask. A tick while a check is still running asks for one more
      // check after it rather than being lost, so each check sees the time of
      // the latest tick at least, however long the store takes to read.
      const ticks = yield* Queue.sliding<void>(1)
      yield* Queue.offer(ticks, undefined)
      yield* Effect.sleep(CHECK_EVERY).pipe(
        Effect.andThen(Queue.offer(ticks, undefined)),
        Effect.forever,
        Effect.forkScoped,
      )
      yield* Queue.take(ticks).pipe(Effect.andThen(check), Effect.forever, Effect.forkScoped)

      return CredentialKeeper.of({ credentialsFor, credentialsAfterRejection })
    }),
  )
}
