/**
 * How fast a limit window is being spent (GLOSSARY.md, *Burn rate*), worked
 * out from its recorded history.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A limit window as it stood from `at` on, until the point after it. */
export interface HistoryPoint {
  /** When the provider said it, epoch milliseconds. */
  readonly at: number
  /** The share used, 0 to 1. */
  readonly usedShare: number
  /** When the window was to reset, epoch milliseconds. */
  readonly resetsAt: number
}

/**
 * How far a reset time may move and still be the same reset: providers
 * round it differently in headers and on the usage endpoint.
 */
const SAME_RESET_MS = 60_000

/** True when `next` says nothing about a window that `last` did not. */
export const sameReading = (last: HistoryPoint, next: HistoryPoint) =>
  last.usedShare === next.usedShare &&
  // An untouched window's reset time moves along with the clock.
  (next.usedShare === 0 || Math.abs(next.resetsAt - last.resetsAt) <= SAME_RESET_MS)

/** The stretch window `id`'s burn rate is measured over: a full day for a weekly window. */
export const burnPeriod = (id: string) =>
  id === "five-hour" ? HOUR : id === "monthly" ? 7 * DAY : DAY

/** When the window `id` that resets at `resetsAt` began. */
const beganAt = (id: string, resetsAt: number) => {
  if (id === "five-hour") return resetsAt - 5 * HOUR
  if (id !== "monthly") return resetsAt - 7 * DAY
  const last = new Date(resetsAt - 1)
  return Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), 1)
}

/** The share of window `id` spent going from `last` to `next`. */
const spentBetween = (id: string, last: HistoryPoint, next: HistoryPoint) => {
  // It reset on time: what is used now was all spent since.
  if (next.at >= last.resetsAt && next.resetsAt > last.resetsAt + SAME_RESET_MS) {
    return next.usedShare
  }
  // Money is never unspent: a spend limit's share falls when the limit is raised.
  if (id === "monthly") return Math.max(0, next.usedShare - last.usedShare)
  // Refilled early, as a limit reset does without moving the reset time. A
  // smaller fall is a reading that arrived late or was rounded otherwise;
  // subtracting it makes the next rise back add up to nothing.
  return next.usedShare < last.usedShare / 2 ? next.usedShare : next.usedShare - last.usedShare
}

/** The share of window `id` spent over all of `points`, oldest first; above 1 when it was refilled. */
export const spentShare = (id: string, points: ReadonlyArray<HistoryPoint>) => {
  let spent = 0
  for (let i = 1; i < points.length; i++) {
    const last = points[i - 1]
    const next = points[i]
    if (last !== undefined && next !== undefined) spent += spentBetween(id, last, next)
  }
  return Math.max(0, spent)
}

/**
 * The share of window `id` spent per day at `now`, over its burn period, or
 * none when `points` is empty. Where the history does not reach back that
 * far, the window's first reading is taken as spent evenly since it began.
 */
export const burnPerDay = (
  id: string,
  points: ReadonlyArray<HistoryPoint>,
  now: number,
): number | undefined => {
  const first = points[0]
  if (first === undefined) return undefined
  const from = now - burnPeriod(id)
  const before = points.findLastIndex((point) => point.at <= from)
  if (before !== -1) return (spentShare(id, points.slice(before)) / (now - from)) * DAY
  const began = Math.min(beganAt(id, first.resetsAt), first.at)
  const since = Math.max(from, began)
  const assumed =
    first.at === began
      ? first.usedShare
      : (first.usedShare * (first.at - since)) / (first.at - began)
  // A window that only just began says little yet: a quarter of the period at least.
  const span = Math.max(now - since, burnPeriod(id) / 4)
  return ((assumed + spentShare(id, points)) / span) * DAY
}
