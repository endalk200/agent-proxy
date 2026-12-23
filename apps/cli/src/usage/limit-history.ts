import { Clock, Effect } from "effect"

import type { Account, Provider } from "../accounts/account.ts"
import { burnPerDay, spentShare } from "./burn.ts"
import { UsageStore, type WindowHistory } from "./store.ts"
import { isWindowOf } from "./usage.ts"

/**
 * How limit windows moved lately, and how much each one holds next to the
 * same window of its pool's other accounts, so that a pool's windows can be
 * added up: 10% of a Max 20x plan is not 10% of a Pro.
 */

const DAY = 86_400_000

/** How far back the answer goes. */
const SHOWN_MS = 7 * DAY

/** How far back a window's capacity is worked out from. */
const MEASURED_MS = 28 * DAY

/** The least share of a window seen spent for its capacity to be worked out: readings come in whole percents. */
const MEASURABLE = 0.1

/** Shares are fractions of whole percents, whose differences come out a hair off. */
const HAIR = 1e-9

/** `GET /api/limits/history`. */
export interface LimitHistory {
  readonly from: number
  readonly to: number
  readonly windows: ReadonlyArray<{
    readonly accountId: string
    /** The window's id, such as `weekly`. */
    readonly id: string
    /**
     * How much it holds, in units that compare only with the same window of
     * its provider's other accounts.
     */
    readonly capacity: number
    /** Its burn rate now, in points of `usedPct` a day. */
    readonly burnPctPerDay: number
    /**
     * Its readings, oldest first, each standing until the next. The first
     * can be from before `from`.
     */
    readonly points: ReadonlyArray<{ readonly at: number; readonly usedPct: number }>
  }>
}

/**
 * How many times the smallest plan's allowance `plan` holds, such as 20 for
 * "Max 20x": 1 for a Claude plan that names no size, and none for a Codex
 * one, whose names don't say.
 */
const planSize = (provider: Provider, plan: string) => {
  const named = /(\d+)x\b/i.exec(plan)?.[1]
  return named === undefined ? (provider === "claude" ? 1 : undefined) : Number(named)
}

/**
 * The least a window may measure, next to the most any like it did for its
 * plan's size. Using an account outside the proxy takes some of its share at
 * no cost the proxy sees, so a window that measures below this was mostly
 * spent elsewhere, and its plan says more.
 */
const TRUSTED = 1 / 4

/** One window with what its capacity is worked out from. */
interface Measured {
  readonly history: WindowHistory
  readonly provider: Provider
  readonly plan: string
  /** Its plan's size, when the plan's name says. */
  readonly size: number | undefined
  /** The equivalent cost, in USD, that would use it up; none when that cannot be told. */
  readonly costUsd: number | undefined
}

/** What `window` measured for each time its plan holds the smallest one's allowance. */
const perSize = ({ costUsd, size }: Measured) =>
  costUsd === undefined ? undefined : costUsd / (size ?? 1)

/** Whether `window` measured enough, next to those of `peers` whose plans compare with its own. */
const isTrusted = (window: Measured, peers: ReadonlyArray<Measured>) => {
  const own = perSize(window)
  const like = peers.filter(
    (peer) => peer.plan === window.plan || (peer.size !== undefined && window.size !== undefined),
  )
  return own !== undefined && own >= Math.max(...like.map((peer) => perSize(peer) ?? 0)) * TRUSTED
}

/**
 * What using up `history`'s window would cost at API list prices: the cost
 * of what it paid for, over the share that took. None when too little of it
 * was seen spent, or some of what it paid for is unpriced. Usage after the
 * last reading is left out, as no share is known for it yet.
 */
const measure = Effect.fnUntraced(function* (history: WindowHistory) {
  const spent = spentShare(history.windowId, history.points)
  const first = history.points[0]
  const last = history.points.at(-1)
  if (first === undefined || last === undefined || spent < MEASURABLE - HAIR) return undefined
  const costs = yield* (yield* UsageStore).costBetween(history.accountId, first.at, last.at)
  let total = 0
  for (const { model, costUsd } of costs) {
    if (history.windowId !== "weekly" && !isWindowOf(history.windowId, model)) continue
    if (costUsd === undefined) return undefined
    total += costUsd
  }
  return total === 0 ? undefined : total / spent
})

/**
 * `window`'s capacity next to `peers`, the same window across its pool. One
 * not measured, or not to be trusted, is taken from its plan's size, scaled
 * by what the trusted ones turned out to hold for theirs.
 */
const capacityOf = (window: Measured, peers: ReadonlyArray<Measured>) => {
  if (window.costUsd !== undefined && isTrusted(window, peers)) return window.costUsd
  const trusted = peers
    .filter((peer) => isTrusted(peer, peers))
    .flatMap((peer) => perSize(peer) ?? [])
  const typical =
    trusted.length === 0 ? 1 : trusted.reduce((sum, value) => sum + value, 0) / trusted.length
  return (window.size ?? 1) * typical
}

/** The weekly and per-model weekly windows of `accounts`: the ones a pool runs out of for days. */
export const limitHistory = Effect.fnUntraced(function* (accounts: ReadonlyArray<Account>) {
  const now = yield* Clock.currentTimeMillis
  const from = now - SHOWN_MS
  const held = new Map(accounts.map((account) => [account.id, account]))
  const histories = yield* (yield* UsageStore).history(now - MEASURED_MS)
  const measured: Array<Measured> = []
  for (const history of histories) {
    const account = held.get(history.accountId)
    if (account === undefined || !/^weekly(:|$)/.test(history.windowId)) continue
    measured.push({
      history,
      provider: account.provider,
      plan: account.plan,
      size: planSize(account.provider, account.plan),
      costUsd: yield* measure(history),
    })
  }
  return {
    from,
    to: now,
    windows: measured.map((window) => {
      const { accountId, windowId, points } = window.history
      const shown = Math.max(
        0,
        points.findLastIndex((point) => point.at <= from),
      )
      return {
        accountId,
        id: windowId,
        capacity: capacityOf(
          window,
          measured.filter(
            (peer) => peer.provider === window.provider && peer.history.windowId === windowId,
          ),
        ),
        burnPctPerDay: Math.round((burnPerDay(windowId, points, now) ?? 0) * 10_000) / 100,
        points: points
          .slice(shown)
          .map(({ at, usedShare }) => ({ at, usedPct: Math.round(usedShare * 1000) / 10 })),
      }
    }),
  } satisfies LimitHistory
})
