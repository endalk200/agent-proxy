import { Clock, Context, DateTime, Duration, Effect, Layer } from "effect"

import { LimitWindows } from "../usage/limit-windows.ts"
import { UsageStore } from "../usage/store.ts"
import { type Account, type AccountStatus, accountStatus, type Provider } from "./account.ts"
import { AccountChanges } from "./changes.ts"
import { AccountStore, type AccountStoreError } from "./store.ts"

/**
 * The router (ADR-0003): chooses which account of a pool serves each
 * request. Headroom comes from the limit windows the daemon knows, the same
 * ones the dashboard shows.
 *
 * - A session goes to its bound account while that account is Active and the
 *   session has not been idle for an hour. It is bound per model, as providers
 *   cache prompts per model: a model new to the session joins the account the
 *   session last used, and one that account cannot serve moves alone.
 * - Otherwise, and for a request with no session, the request goes to the
 *   highest-priority Active account; accounts sharing a priority go by the
 *   most headroom, and unknown headroom counts as full.
 * - A used-up window of the account's cools it down until the window resets,
 *   and raises `AccountChanges`' signal. A redeemed limit reset, or a later
 *   read of the account's windows that shows room, ends that cooldown early.
 *   These cooldowns are kept in the usage store too, so a restarted daemon
 *   still skips an account until its limit resets.
 * - A short rate limit, and a used-up window of one model, cool the account
 *   down for the model asked for only: it stays Active for the others. One
 *   that was the whole account's after all costs each other model one
 *   failover, which no client notices; the reverse would take a healthy
 *   account from every session. They are kept in memory only, as asking the
 *   provider again costs no more than that.
 * - Session bindings live in memory only.
 */

/** What a provider's answer says about the account's limits, as its adapter reads it. */
export type LimitSignal =
  /** Not limited. */
  | { readonly _tag: "Within" }
  /** A short rate limit, such as per minute: retry after `retryAfterMs`. */
  | { readonly _tag: "RateLimited"; readonly retryAfterMs: number }
  /**
   * A plan's usage window is used up until `resetsAt` (epoch milliseconds).
   * `window` names it in the provider's words, such as Claude's `five_hour`.
   * `scope` says whether it is the whole account's, or only the model's that
   * the request asked for.
   */
  | {
      readonly _tag: "WindowLimited"
      readonly resetsAt: number
      readonly window: string | undefined
      readonly scope: "account" | "model"
    }

/** A cooldown: an account out of its pool, or out of it for one model, until `until` (epoch milliseconds). */
export interface Cooldown {
  readonly until: number
  /** The usage window that ran out, in the provider's words, if it named one; none for a short rate limit. */
  readonly window: string | undefined
}

/** A cooldown as the router holds it, and when a provider's answer last said so, in epoch milliseconds. */
interface RunningCooldown extends Cooldown {
  readonly saidAt: number
}

type ModelCooldowns = Map<string, Map<string | undefined, RunningCooldown>>

/** The cooldown that ends last, if there is any. */
const later = (a: RunningCooldown | undefined, b: RunningCooldown | undefined) =>
  a === undefined || (b !== undefined && b.until > a.until) ? b : a

/** What a request says that decides where it goes: its session and its model, when it names them. */
export interface RoutedRequest {
  readonly session: string | undefined
  readonly model: string | undefined
}

/** Where a request goes. */
export type Choice =
  /**
   * `seen` is the session's binding as the router saw it when choosing; hand
   * it back to `record`, so an answer that arrives after the session moved on
   * never moves it back.
   */
  | { readonly _tag: "Chosen"; readonly account: Account; readonly seen: SeenBinding }
  /**
   * No account can serve it now, and at least one is cooling down; `cooldown`,
   * account `accountId`'s, ends first. `model` is the model asked for when an
   * account is out for that model only.
   */
  | {
      readonly _tag: "CoolingDown"
      readonly cooldown: Cooldown
      readonly accountId: string
      readonly model: string | undefined
    }
  /** No account can serve it until the owner acts: each one needs sign-in or is disabled, or there is none. */
  | { readonly _tag: "Unavailable"; readonly accounts: ReadonlyArray<Account> }

/** A session's binding as the router saw it when it chose an account; opaque to callers. */
export type SeenBinding = object | undefined

/** How the router sees accounts right now, for the daemon API. */
export interface RoutingView {
  readonly status: (account: Account) => AccountStatus
  /** When the account's cooldown ends, if one is running. */
  readonly cooldownEndsAt: (account: Account) => number | undefined
  /**
   * Every Active account of `provider`'s pool, in the order new sessions go
   * to them now: by priority, then the most headroom. The first gets the
   * next new session; each after it gets one when those before it can't.
   */
  readonly newSessionsOrder: (
    accounts: ReadonlyArray<Account>,
    provider: Provider,
  ) => ReadonlyArray<Account>
}

/** How long a session keeps its account without a request. */
const SESSION_IDLE_MS = Duration.toMillis(Duration.hours(1))

/**
 * The shortest cooldown: a limit that says it is already over still keeps
 * the account out briefly, so a request never retries it at once.
 */
const MIN_COOLDOWN_MS = 1000

/**
 * The share a window must have left for a read of it to end a cooldown: the
 * provider's usage endpoint can lag a little behind its limits.
 */
const ROOM = 0.05

/**
 * A session's account for one model. Its identity is what `SeenBinding` compares, so it is
 * replaced only when the session moves to another account; a request that
 * keeps the session on its account only moves `at`.
 */
interface Binding {
  readonly accountId: string
  /** When the session last sent a request, in epoch milliseconds. */
  at: number
}

const bindingKey = (provider: Provider, session: string) => `${provider}\u0000${session}`

const letters = (text: string) => text.toLowerCase().replaceAll(/[^a-z0-9]/g, "")

/** Whether per-model weekly window `id`, such as `weekly:Fable`, is `model`'s, such as `claude-fable-5-2`. */
const isWindowOf = (id: string, model: string) =>
  id.startsWith("weekly:") && letters(model).includes(letters(id.slice("weekly:".length)))

const logCoolingDown = (account: Account, cooldown: Cooldown, model?: string) =>
  Effect.logInfo("account cooling down").pipe(
    Effect.annotateLogs({
      account: account.id,
      until: DateTime.formatIso(DateTime.makeUnsafe(cooldown.until)),
      window: cooldown.window ?? (model === undefined ? "unnamed" : "rate limit"),
      ...(model === undefined ? {} : { model }),
    }),
  )

export class Router extends Context.Service<
  Router,
  {
    /**
     * Where `request` for `provider` goes: never to an account in `tried`,
     * which this request already found limited or unable to serve.
     */
    readonly choose: (
      provider: Provider,
      request: RoutedRequest,
      tried: ReadonlySet<string>,
    ) => Effect.Effect<Choice, AccountStoreError>
    /**
     * Records what `account`'s answer to `request` said: a limit cools the
     * account down, for the request's model or altogether; any other answer
     * binds the session to it for that model. Give the session only for an
     * answer that served the request, so an error never moves a session.
     */
    readonly record: (
      account: Account,
      request: RoutedRequest,
      signal: LimitSignal,
      seen?: SeenBinding,
    ) => Effect.Effect<void>
    readonly view: Effect.Effect<RoutingView>
    /**
     * Ends `account`'s cooldowns now that used-up limit windows caused, as
     * after the owner redeemed a limit reset. A short rate limit's cooldown
     * stays: the provider asked to wait.
     */
    readonly endWindowCooldown: (account: Account) => Effect.Effect<void>
    /**
     * Ends each of `account`'s cooldowns from a used-up limit window that the
     * windows just read from its provider show has room again: the provider
     * reset it early, the plan changed, or a limit reset was redeemed
     * elsewhere. The read was asked for at `askedAt`; a limit met since then
     * is newer than it and stays.
     */
    readonly windowsRead: (account: Account, askedAt: number) => Effect.Effect<void>
  }
>()("agent-proxy/Router") {
  static readonly layer = Layer.effect(
    Router,
    Effect.gen(function* () {
      const store = yield* AccountStore
      const changes = yield* AccountChanges
      const limits = yield* LimitWindows
      const usage = yield* UsageStore
      /** Each session's account per model; a request that names no model has its own. */
      const bindings = new Map<string, Map<string | undefined, Binding>>()
      const stored = yield* usage
        .cooldowns(yield* Clock.currentTimeMillis)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not read the cooldowns from before the restart").pipe(
              Effect.annotateLogs({ cause: error.message }),
              Effect.as(new Map<string, Cooldown>()),
            ),
          ),
        )
      /** The cooldowns of whole accounts, by account id. */
      const cooldowns = new Map<string, RunningCooldown>(
        [...stored].map(([id, cooldown]) => [id, { ...cooldown, saidAt: -Infinity }]),
      )
      // The cooldowns for one model, by account id and then model; a request
      // that names no model has its own. A short rate limit is kept beside a
      // used-up window, so ending the window early leaves it running.
      const rateLimits: ModelCooldowns = new Map()
      const modelWindows: ModelCooldowns = new Map()

      const running = (cooldown: RunningCooldown | undefined, now: number) =>
        cooldown !== undefined && cooldown.until > now ? cooldown : undefined
      const coolingAt = (now: number) => (account: Account) =>
        running(cooldowns.get(account.id), now)

      const viewAt = (now: number): RoutingView => {
        const cooling = coolingAt(now)
        const headroom = (account: Account) => limits.headroom(account.id, now) ?? 1
        const status = (account: Account) => accountStatus(account, cooling(account) !== undefined)
        return {
          status,
          // Only a cooldown that decides the status is reported: a disabled
          // or signed-out account is not waiting for its limit to reset.
          cooldownEndsAt: (account) =>
            status(account) === "cooling-down" ? cooling(account)?.until : undefined,
          newSessionsOrder: (accounts, provider) =>
            accounts
              .filter((account) => account.provider === provider && status(account) === "active")
              .toSorted((a, b) => a.priority - b.priority || headroom(b) - headroom(a)),
        }
      }

      const choose = Effect.fn("Router.choose")(function* (
        provider: Provider,
        { session, model }: RoutedRequest,
        tried: ReadonlySet<string>,
      ) {
        const now = yield* Clock.currentTimeMillis
        const accounts = yield* store.list
        const view = viewAt(now)
        const forModel = (account: Account) =>
          later(
            running(rateLimits.get(account.id)?.get(model), now),
            running(modelWindows.get(account.id)?.get(model), now),
          )
        const servable = accounts.filter(
          (account) =>
            account.provider === provider &&
            !tried.has(account.id) &&
            view.status(account) === "active" &&
            forModel(account) === undefined,
        )

        const models =
          session === undefined ? undefined : bindings.get(bindingKey(provider, session))
        const own = models?.get(model)
        // The model's own account, else the one the session last used for another model.
        const bound = [own, ...[...(models?.values() ?? [])].toSorted((a, b) => b.at - a.at)]
          .filter((binding) => binding !== undefined && now - binding.at < SESSION_IDLE_MS)
          .flatMap((binding) => servable.filter((account) => account.id === binding?.accountId))[0]
        const account = bound ?? view.newSessionsOrder(servable, provider)[0]
        if (account !== undefined) return { _tag: "Chosen", account, seen: own } satisfies Choice

        // Out of the pool only until a limit resets: the client hears when.
        // Only a cooldown still running counts: one that ended, even for an
        // account this request tried, says nothing of when to come back.
        const waiting = accounts.flatMap((candidate) => {
          const status = view.status(candidate)
          if (candidate.provider !== provider) return []
          if (status !== "cooling-down" && status !== "active") return []
          const whole = running(cooldowns.get(candidate.id), now)
          // The account is back once all of them have ended.
          const cooldown = later(whole, forModel(candidate))
          return cooldown === undefined
            ? []
            : [{ cooldown, accountId: candidate.id, modelOnly: whole === undefined }]
        })
        const first = waiting.toSorted((a, b) => a.cooldown.until - b.cooldown.until)[0]
        return first === undefined
          ? ({ _tag: "Unavailable", accounts } satisfies Choice)
          : ({
              _tag: "CoolingDown",
              cooldown: first.cooldown,
              accountId: first.accountId,
              model: waiting.some(({ modelOnly }) => modelOnly) ? model : undefined,
            } satisfies Choice)
      })

      const coolDown = (account: Account, cooldown: Cooldown, now: number) =>
        Effect.suspend(() => {
          // Answers in flight together can arrive in any order: a short limit
          // never shortens a longer cooldown already running.
          const current = cooldowns.get(account.id)
          if (current !== undefined && current.until >= cooldown.until) {
            cooldowns.set(account.id, { ...current, saidAt: now })
            return Effect.void
          }
          cooldowns.set(account.id, { ...cooldown, saidAt: now })
          return logCoolingDown(account, cooldown).pipe(
            Effect.andThen(changes.signal),
            // Kept for a restarted daemon; one that cannot keep it still
            // routes by it until it stops.
            Effect.andThen(
              usage
                .saveCooldown(account.id, cooldown)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("could not save a cooldown").pipe(
                      Effect.annotateLogs({ account: account.id, cause: error.message }),
                    ),
                  ),
                ),
            ),
          )
        })

      /** Cools `account` down for requests that ask for `model`, or name none. */
      const coolDownFor = (
        all: ModelCooldowns,
        account: Account,
        model: string | undefined,
        cooldown: Cooldown,
        now: number,
      ) =>
        Effect.suspend(() => {
          // Clients name the models, so those whose cooldowns ended are dropped.
          const models = new Map(
            [...(all.get(account.id) ?? [])].filter(([, { until }]) => until > now),
          )
          all.set(account.id, models)
          const current = models.get(model)
          if (current !== undefined && current.until >= cooldown.until) {
            models.set(model, { ...current, saidAt: now })
            return Effect.void
          }
          models.set(model, { ...cooldown, saidAt: now })
          return logCoolingDown(account, cooldown, model ?? "none named")
        })

      /** Binds `session` to `account` for `model`, unless it moved on since the request was routed by `seen`. */
      const bind = (
        account: Account,
        session: string,
        model: string | undefined,
        seen: SeenBinding,
        now: number,
      ) => {
        const key = bindingKey(account.provider, session)
        const models = bindings.get(key) ?? new Map<string | undefined, Binding>()
        bindings.set(key, models)
        const current = models.get(model)
        // Rebind only from the binding this request was routed by: a late
        // answer from an account the session has since left is ignored.
        // Staying on the same account keeps the binding, so a failover
        // routed by it while this answer was in flight can still rebind.
        if (current !== undefined && current.accountId === account.id) {
          current.at = now
        } else if (current === undefined || current === seen) {
          models.set(model, { accountId: account.id, at: now })
        }
      }

      const dropIdleBindings = (now: number) => {
        for (const [key, models] of bindings) {
          for (const [model, binding] of models) {
            if (now - binding.at >= SESSION_IDLE_MS) models.delete(model)
          }
          if (models.size === 0) bindings.delete(key)
        }
      }

      const record = Effect.fn("Router.record")(function* (
        account: Account,
        { session, model }: RoutedRequest,
        signal: LimitSignal,
        seen?: SeenBinding,
      ) {
        const now = yield* Clock.currentTimeMillis
        switch (signal._tag) {
          case "Within":
            dropIdleBindings(now)
            if (session !== undefined) bind(account, session, model, seen, now)
            return
          case "RateLimited": {
            const until = now + Math.max(MIN_COOLDOWN_MS, signal.retryAfterMs)
            return yield* coolDownFor(rateLimits, account, model, { until, window: undefined }, now)
          }
          case "WindowLimited": {
            const cooldown = {
              until: Math.max(now + MIN_COOLDOWN_MS, signal.resetsAt),
              window: signal.window,
            }
            return yield* signal.scope === "model"
              ? coolDownFor(modelWindows, account, model, cooldown, now)
              : coolDown(account, cooldown, now)
          }
        }
      })

      /** Ends `account`'s own cooldown, and tells the watcher and the usage store. */
      const endCooldown = (account: Account, cooldown: Cooldown) =>
        Effect.suspend(() => {
          cooldowns.delete(account.id)
          return Effect.logInfo("account cooldown ended early").pipe(
            Effect.annotateLogs({ account: account.id, window: cooldown.window ?? "unnamed" }),
            Effect.andThen(
              usage
                .endCooldown(account.id)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("could not forget an ended cooldown").pipe(
                      Effect.annotateLogs({ account: account.id, cause: error.message }),
                    ),
                  ),
                ),
            ),
            Effect.andThen(changes.signal),
          )
        })

      /**
       * Ends each of `account`'s window cooldowns that `ended` says is over,
       * given the model it is for, or none for the whole account's.
       */
      const endWindowCooldowns = (
        account: Account,
        ended: (cooldown: RunningCooldown, model?: string) => boolean,
      ) =>
        Effect.suspend(() => {
          const models = modelWindows.get(account.id)
          for (const [model, cooldown] of models ?? []) {
            if (ended(cooldown, model ?? "")) models?.delete(model)
          }
          const current = cooldowns.get(account.id)
          return current !== undefined && ended(current)
            ? endCooldown(account, current)
            : Effect.void
        })

      const windowsRead = Effect.fnUntraced(function* (account: Account, askedAt: number) {
        const now = yield* Clock.currentTimeMillis
        const hasRoom = (limits.headroom(account.id, now) ?? 0) >= ROOM
        const modelHasRoom = (model: string) => {
          const own = limits.known(account.id).filter((window) => isWindowOf(window.id, model))
          // A read that lists no window for the model says it has only the account's.
          return own.length === 0
            ? hasRoom
            : own.every((window) => window.resetsAt <= now || 1 - window.usedShare >= ROOM)
        }
        yield* endWindowCooldowns(
          account,
          (cooldown, model) =>
            cooldown.saidAt < askedAt && (model === undefined ? hasRoom : modelHasRoom(model)),
        )
      })

      return Router.of({
        choose,
        record,
        view: Effect.map(Clock.currentTimeMillis, viewAt),
        endWindowCooldown: (account) => endWindowCooldowns(account, () => true),
        windowsRead,
      })
    }),
  )
}
