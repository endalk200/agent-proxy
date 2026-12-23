import type { Account, AccountLimits, LimitHistory, LimitWindow } from "./daemon-api.ts"
import { dayText, timeText, until, weekdayText } from "./format.ts"

/**
 * Runways (GLOSSARY.md): whether a limit window, or a whole pool's, lasts
 * until it resets at the rate it is being spent. The daemon says how fast;
 * this module says what follows from it, and none of it draws anything.
 */

const DAY = 86_400_000
const WEEK = 7 * DAY

/** Readings older than this say too little about now to look ahead from. */
export const STALE_MS = 3_600_000

/** What a window comes to at its burn rate: used up before it resets, or some of it left over. */
export type Runway =
  | { readonly kind: "runs-out"; readonly at: number; readonly before: number }
  | { readonly kind: "lasts"; readonly leftPct: number }

/** `window`'s runway at `now`; none for one used up, untouched, already reset, or read too long ago. */
export const windowRunway = (window: LimitWindow, now: number): Runway | undefined => {
  const burn = window.burnPctPerDay
  const left = 100 - window.usedPct
  if (burn === undefined || left <= 0 || window.usedPct <= 0) return undefined
  if (window.resetsAt <= now || now - window.asOf > STALE_MS) return undefined
  const atReset = left - (burn * (window.resetsAt - now)) / DAY
  if (atReset >= 0) return { kind: "lasts", leftPct: atReset }
  const at = now + (left / burn) * DAY
  return { kind: "runs-out", at, before: window.resetsAt - at }
}

/** "3:40 PM" within a day of `now`, "Wed 3:40 PM" within a week, "Dec 30" past that. */
export const momentText = (at: number, now: number) =>
  at - now < DAY
    ? timeText(at)
    : at - now < WEEK - DAY / 2
      ? `${weekdayText(at)} ${timeText(at)}`
      : dayText(at)

/** A runway in words: "~68% left at reset", or "Runs out Wed 10:00 AM" and then ", 3d 2h before reset". */
export const runwayText = (runway: Runway, now: number): readonly [string, string] =>
  runway.kind === "runs-out"
    ? [`Runs out ${momentText(runway.at, now)}`, `, ${until(runway.before, 0)} before reset`]
    : [`~${wholePct(runway.leftPct)}% left at reset`, ""]

// ------------------------------------------------------------------- pools

/** One account's part in its pool's runway. */
export interface Member {
  readonly account: Account
  /** Its share of the pool's whole allowance, 0 to 1. */
  readonly weight: number
  /** The share of its own window left now, 0 to 100. */
  readonly leftPct: number
  readonly resetsAt: number
  /** When it can serve: now, or when its cooldown ends. */
  readonly servesFrom: number
}

/** The share of an allowance left at `t`, 0 to 100. */
export interface Level {
  readonly t: number
  readonly leftPct: number
}

/** A stretch of time. */
export interface Stretch {
  readonly from: number
  readonly to: number
}

/** A stretch in which one priority's accounts serve; none while every account is used up. */
export interface Shift {
  readonly from: number
  readonly to: number
  readonly accountIds: ReadonlyArray<string>
}

/** An account's window resetting in the forecast, and the share of the pool that brings back. */
export interface Refill {
  readonly t: number
  readonly accountId: string
  readonly gainPct: number
}

export interface Forecast {
  /** From now on: straight lines between levels, with two at one time where a window resets. */
  readonly levels: ReadonlyArray<Level>
  /** The same for each account's own window, by account id. */
  readonly byAccount: ReadonlyMap<string, ReadonlyArray<Level>>
  readonly shifts: ReadonlyArray<Shift>
  readonly refills: ReadonlyArray<Refill>
  /** The first time every account is used up, until one is back; none when that never comes. */
  readonly out: Stretch | undefined
  /** From now until a cooldown ends, when that is all that keeps every account with some left out. */
  readonly paused: Stretch | undefined
  /** When each account has none left, by account id. */
  readonly usedUp: ReadonlyMap<string, ReadonlyArray<Stretch>>
}

/** One window of a pool, such as `weekly`, added up across the accounts that can serve. */
export interface PoolWindow {
  readonly id: string
  readonly label: string
  readonly members: ReadonlyArray<Member>
  /** When the oldest of its accounts' readings is from. */
  readonly asOf: number
  readonly leftPct: number
  /**
   * Points of the pool's allowance spent a day; none when the daemon is too
   * old to say. It counts what accounts no longer able to serve were
   * spending, since that now falls to these.
   */
  readonly burnPctPerDay: number | undefined
  /** How it got here: each level stands until the next. */
  readonly past: ReadonlyArray<Level>
  /** The same for each account's own window, by account id. */
  readonly pastByAccount: ReadonlyMap<string, ReadonlyArray<Level>>
}

/** True for an account a session can go to now, or once its cooldown ends. */
const serves = (account: Account) =>
  account.status === "active" || account.status === "cooling-down"

/** The levels of windows `series`, added up by weight over those known at each time. */
const addUp = (
  series: ReadonlyArray<{ readonly weight: number; readonly levels: ReadonlyArray<Level> }>,
): ReadonlyArray<Level> => {
  const times = [...new Set(series.flatMap(({ levels }) => levels.map(({ t }) => t)))].toSorted(
    (a, b) => a - b,
  )
  return times.map((t) => {
    let left = 0
    let weight = 0
    for (const one of series) {
      const level = one.levels.findLast((candidate) => candidate.t <= t)
      if (level === undefined) continue
      left += level.leftPct * one.weight
      weight += one.weight
    }
    return { t, leftPct: weight === 0 ? 0 : left / weight }
  })
}

/**
 * Window `id` of a pool, `accounts`, at `now`, or none when no account that
 * can serve has it. `history` weighs the accounts and says how each moved;
 * without it they weigh the same and the past is empty.
 */
export const poolWindow = (
  id: string,
  accounts: ReadonlyArray<Account>,
  limits: ReadonlyMap<string, AccountLimits> | undefined,
  history: LimitHistory | undefined,
  now: number,
): PoolWindow | undefined => {
  const having = accounts.flatMap((account) => {
    const window = limits?.get(account.id)?.windows.find((candidate) => candidate.id === id)
    if (window === undefined) return []
    const past = history?.windows.find(
      (candidate) => candidate.accountId === account.id && candidate.id === id,
    )
    return [{ account, window, past }]
  })
  const held = having.filter(({ account }) => serves(account))
  if (held.length === 0) return undefined
  // Capacities compare only when the same answer gives every account's.
  const sized = having.every(({ past }) => past !== undefined && past.capacity > 0)
  const capacity = (one: (typeof having)[number]) => (sized ? (one.past?.capacity ?? 1) : 1)
  const total = held.reduce((sum, one) => sum + capacity(one), 0)
  // The daemon reads an account out of the pool no more, so only the history
  // says what is left of its burn rate as the day it was measured over passes.
  const burns = having.map((one) => {
    const burn = serves(one.account) ? one.window.burnPctPerDay : (one.past?.burnPctPerDay ?? 0)
    return burn === undefined ? undefined : (burn * capacity(one)) / total
  })
  const from = history?.from ?? now
  const parts = held.map((one) => {
    const { account, window } = one
    const weight = capacity(one) / total
    // One whose reset the daemon has yet to read is as good as full.
    const reset = window.resetsAt <= now
    const leftPct = reset ? 100 : Math.min(100, Math.max(0, 100 - window.usedPct))
    const weeksPast = reset ? Math.floor((now - window.resetsAt) / WEEK) + 1 : 0
    const member: Member = {
      account,
      weight,
      leftPct,
      resetsAt: window.resetsAt + weeksPast * WEEK,
      servesFrom:
        account.cooldownEndsAt === null ? now : Math.max(now, Date.parse(account.cooldownEndsAt)),
    }
    const levels = (one.past?.points ?? [])
      .filter((point) => point.at < now)
      .map((point): Level => ({ t: Math.max(from, point.at), leftPct: 100 - point.usedPct }))
    return {
      member,
      weight,
      levels: [...levels, { t: now, leftPct }],
    }
  })
  return {
    id,
    label: held[0]?.window.label ?? id,
    members: parts.map(({ member }) => member),
    asOf: Math.min(...held.map(({ window }) => window.asOf)),
    leftPct: parts.reduce((sum, { member }) => sum + member.weight * member.leftPct, 0),
    burnPctPerDay: burns.reduce(
      (sum, burn) => (sum === undefined || burn === undefined ? undefined : sum + burn),
      0,
    ),
    past: addUp(parts),
    pastByAccount: new Map(parts.map(({ member, levels }) => [member.account.id, levels])),
  }
}

/** Less of the pool than this is used up. */
const NOTHING = 1e-6

/** What can be said at an unknown burn rate. */
const NO_FORECAST: Forecast = {
  levels: [],
  byAccount: new Map(),
  shifts: [],
  refills: [],
  out: undefined,
  paused: undefined,
  usedUp: new Map(),
}

/** `stretches` with `next` added, joined to the last when it goes on from it. */
const extend = (stretches: Array<Stretch>, next: Stretch) => {
  const last = stretches.at(-1)
  if (last !== undefined && last.to === next.from) {
    stretches[stretches.length - 1] = { from: last.from, to: next.to }
  } else stretches.push(next)
}

/**
 * What becomes of `pool` from `now` to `to` at its burn rate: it is spent
 * from the accounts of the first priority with any left, as sessions are
 * routed, spread over the accounts that share it. An account sits out its
 * cooldown, and is full again when its window resets. A per-model window
 * takes `main`, the forecast of the pool's own week: an account that has used
 * that up serves no model. Empty when the burn rate is unknown.
 */
export const forecast = (pool: PoolWindow, now: number, to: number, main?: Forecast): Forecast => {
  const burn = pool.burnPctPerDay
  if (burn === undefined) return NO_FORECAST
  const state = pool.members.map((member) => ({
    id: member.account.id,
    priority: member.account.priority,
    /** What it holds when full, and what is left of that, in points of the pool. */
    full: member.weight * 100,
    left: member.weight * member.leftPct,
    resetsAt: member.resetsAt,
    servesFrom: member.servesFrom,
    barred: main?.usedUp.get(member.account.id) ?? [],
  }))
  const levels: Array<Level> = []
  const byAccount = new Map(state.map(({ id }): [string, Array<Level>] => [id, []]))
  const usedUp = new Map(state.map(({ id }): [string, Array<Stretch>] => [id, []]))
  const shifts: Array<Shift> = []
  const refills: Array<Refill> = []
  const outs: Array<Stretch> = []
  const pauses: Array<Stretch> = []
  let t = now
  const mark = () => {
    if (t > to) return
    levels.push({ t, leftPct: state.reduce((sum, one) => sum + one.left, 0) })
    for (const one of state) {
      byAccount.get(one.id)?.push({ t, leftPct: (one.left / one.full) * 100 })
    }
  }
  // Past `to` by a week, in which every account resets, so that whatever
  // starts before `to` is followed to its end.
  const end = to + WEEK
  mark()
  while (t < end && state.length > 0) {
    const from = t
    const willing = state.filter(
      (one) =>
        one.left > NOTHING && !one.barred.some((stretch) => stretch.from <= t && t < stretch.to),
    )
    const able = willing.filter((one) => one.servesFrom <= t)
    const first = Math.min(...able.map((one) => one.priority))
    const serving = able.filter((one) => one.priority === first)
    const left = serving.reduce((sum, one) => sum + one.left, 0)
    // Whatever changes who can serve: a reset, a cooldown's end, or the
    // account's own week running out or resetting.
    const change = Math.min(
      ...state
        .flatMap((one) => [
          one.resetsAt,
          one.servesFrom,
          ...one.barred.flatMap((stretch) => [stretch.from, stretch.to]),
        ])
        .filter((time) => time > from),
    )
    const empty = serving.length === 0 || burn <= 0 ? Infinity : t + (left / burn) * DAY
    const next = Math.min(t < to ? to : end, change, empty)
    const kept = next === empty ? 0 : 1 - (burn * (next - t)) / DAY / left
    for (const one of state) {
      if (one.left <= NOTHING) extend(usedUp.get(one.id) ?? [], { from, to: next })
    }
    for (const one of serving) one.left *= Math.min(1, Math.max(0, kept))
    if (t < to) shifts.push({ from, to: next, accountIds: serving.map((one) => one.id) })
    if (serving.length === 0) extend(willing.length > 0 ? pauses : outs, { from, to: next })
    t = next
    mark()
    const refilled = state.filter((one) => one.resetsAt <= t)
    for (const one of refilled) {
      if (t <= to) refills.push({ t, accountId: one.id, gainPct: one.full - one.left })
      one.left = one.full
      one.resetsAt += WEEK
    }
    if (refilled.length > 0) mark()
  }
  return {
    levels,
    byAccount,
    shifts,
    refills,
    out: outs.find((stretch) => stretch.from < to),
    paused: pauses.find((stretch) => stretch.from <= now),
    usedUp,
  }
}

/** `leftPct` in whole percents, never claiming more than there is: a full pool's shares can add up a hair short. */
export const wholePct = (leftPct: number) => Math.floor(leftPct + NOTHING)

/** How a pool stands: out now or within a day; out later, or cooling down; lasting; or not being spent. */
export type Tone = "bad" | "warn" | "ok" | "idle"

/** What a pool's `plan` from `now` comes to, in a headline and the line under it. */
export const poolVerdict = (
  pool: PoolWindow,
  plan: Forecast,
  now: number,
): { readonly tone: Tone; readonly head: string; readonly sub: string } => {
  const { out, paused } = plan
  const left = `${wholePct(pool.leftPct)}% left`
  if (pool.burnPctPerDay === undefined) return { tone: "idle", head: "Pace unknown", sub: left }
  if (out !== undefined && out.from <= now) {
    return {
      tone: "bad",
      head: "None left",
      sub: `Back in ${until(out.to, now)}, ${momentText(out.to, now)}`,
    }
  }
  if (paused !== undefined) {
    const back = `Back in ${until(paused.to, now)}, ${momentText(paused.to, now)}`
    return {
      tone: "warn",
      head: "Cooling down",
      sub: out === undefined ? back : `${back}; runs out ${momentText(out.from, now)}`,
    }
  }
  if (out !== undefined) {
    return {
      tone: out.from - now < DAY ? "bad" : "warn",
      head: `Runs out in ${until(out.from, now)}`,
      sub: `${momentText(out.from, now)}, ${until(out.to, out.from)} before any is back`,
    }
  }
  if (pool.burnPctPerDay <= 0) return { tone: "idle", head: "Not being spent", sub: left }
  const low = wholePct(Math.min(...plan.levels.map((level) => level.leftPct)))
  const reset = plan.refills[0]
  const who = pool.members.find((member) => member.account.id === reset?.accountId)?.account.label
  return {
    tone: "ok",
    head: "Lasts the week",
    sub:
      reset === undefined || who === undefined
        ? `Never below ${low}%`
        : `Never below ${low}%, ${who} resets ${momentText(reset.t, now)}`,
  }
}

/** The level at `t`: the one that stood then in a past, or on the line between two in a forecast. */
export const levelAt = (levels: ReadonlyArray<Level>, t: number, stands: boolean) => {
  const index = levels.findLastIndex((level) => level.t <= t)
  const last = levels[index]
  if (last === undefined) return undefined
  const next = levels[index + 1]
  if (stands || next === undefined) return last.leftPct
  return last.leftPct + ((next.leftPct - last.leftPct) * (t - last.t)) / (next.t - last.t)
}
