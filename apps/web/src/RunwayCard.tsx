import { areaY, defineChart, lineY } from "@tanstack/charts"
import { motion } from "@tanstack/charts/motion"
import { Chart } from "@tanstack/charts/react/core"
import { scaleLinear } from "@tanstack/charts/scales/linear"
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"

import { cn } from "@/lib/utils"

import { CHART_INK, ChartTip, useWidth } from "./charts.tsx"
import type { Account, AccountList, Provider } from "./daemon-api.ts"
import { DashCard, Empty, Pending } from "./DashCard.tsx"
import { dayText, pct, timeText, weekdayText } from "./format.ts"
import { asOfText } from "./limits.tsx"
import { accountsOf, labelsText } from "./model.ts"
import {
  type Forecast,
  forecast,
  type Level,
  levelAt,
  poolVerdict,
  type PoolWindow,
  poolWindow,
  STALE_MS,
  type Tone,
  wholePct,
} from "./runway.ts"
import { ProviderMark } from "./ui.tsx"
import { useUsage, useUsageQuery } from "./usage.tsx"
import { useNow } from "./useDaemon.ts"

/**
 * The runway card (GLOSSARY.md, *Runway*): a lane per pool on one time axis,
 * the share left of its weekly allowance over the last days, then where the
 * last day's burn rate takes it, and in words whether that lasts. Pointing at
 * a time in one lane, or stepping to it with the arrow keys, marks it in all.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR
const PAST = 4 * DAY
/** Every weekly window resets once in it. */
const AHEAD = 7 * DAY

/** A pool's weekly window, or a per-model one, and what becomes of it. */
interface Track {
  readonly pool: PoolWindow
  readonly plan: Forecast
  readonly name: string
  readonly color: string
}

interface LaneData {
  readonly provider: Provider
  /** The weekly window of all models. */
  readonly main: Track
  /** `main`, then each per-model weekly window. */
  readonly tracks: ReadonlyArray<Track>
  /** Active accounts without a week to use up, which pay for each request instead. */
  readonly seats: ReadonlyArray<Account>
}

const providerNames: Readonly<Record<Provider, string>> = { claude: "Claude", codex: "Codex" }
/** Claude's own orange, as in its mark, and the theme's blue. */
const providerColors: Readonly<Record<Provider, string>> = {
  claude: "#d97757",
  codex: "var(--chart-3)",
}

/** A per-model window's colour: lighter than its pool's, the more so the further down the list. */
const trackColor = (provider: Provider, index: number) =>
  index === 0
    ? providerColors[provider]
    : `color-mix(in oklab, ${providerColors[provider]}, white ${Math.min(80, 30 + index * 25)}%)`

const toneDot: Readonly<Record<Tone, string>> = {
  ok: "bg-success",
  warn: "bg-warning",
  bad: "bg-danger",
  idle: "bg-muted-foreground",
}
const toneText: Readonly<Record<Tone, string>> = {
  ok: "text-foreground",
  warn: "text-warning",
  bad: "text-danger",
  idle: "text-muted-foreground",
}

/** The lanes of the pools that have a weekly window to look ahead from. */
const useLanes = (list: AccountList, now: number) => {
  const { limits, throttle } = useUsage()
  const history = useUsageQuery(
    "limit-history",
    (client) => client.limitHistory(),
    throttle.charts,
    "limits",
  )
  // Without the history accounts can't be weighed, so wait for it, or for why it won't come.
  const ready = limits !== undefined && (history.data !== undefined || history.error !== undefined)
  const lanes = useMemo((): ReadonlyArray<LaneData> | undefined => {
    if (!ready) return undefined
    return list.pools.flatMap(({ provider }) => {
      const accounts = accountsOf(list, provider)
      const ids = new Set(
        accounts.flatMap((account) => limits?.get(account.id)?.windows.map(({ id }) => id) ?? []),
      )
      const perModel = [...ids].filter((id) => id.startsWith("weekly:")).toSorted()
      const trackOf = (id: string, index: number, main?: Track): Track | undefined => {
        const pool = poolWindow(id, accounts, limits, history.data, now)
        return pool === undefined
          ? undefined
          : {
              pool,
              plan: forecast(pool, now, now + AHEAD, main?.plan),
              name: index === 0 ? "All models" : id.slice("weekly:".length),
              color: trackColor(provider, index),
            }
      }
      const main = trackOf("weekly", 0)
      if (main === undefined) return []
      const seats = accounts.filter((account) => {
        const windows = limits?.get(account.id)?.windows ?? []
        return (
          account.status === "active" &&
          !windows.some(({ id }) => id === "weekly") &&
          windows.some(({ spend, usedPct }) => spend !== undefined && usedPct < 100)
        )
      })
      return [
        {
          provider,
          main,
          tracks: [main, ...perModel.flatMap((id, i) => trackOf(id, i + 1, main) ?? [])],
          seats,
        },
      ]
    })
  }, [ready, list, limits, history.data, now])
  return { lanes, error: history.data === undefined ? history.error : undefined }
}

/** The time being read, and the lane it is read in, which shows the tooltip. */
interface Mark {
  readonly t: number
  readonly lane: Provider
}

/** Whether each pool's week lasts, a lane for each. */
export function RunwayCard(props: { list: AccountList }) {
  const now = useNow(60_000)
  const { lanes, error } = useLanes(props.list, now)
  const [mark, setMark] = useState<Mark | undefined>()
  return (
    <DashCard
      id="runway"
      title="Runway"
      sub="Share left of each pool's week, and where the last day's pace takes it"
    >
      {lanes === undefined ? (
        <Pending error={undefined} short />
      ) : lanes.length === 0 ? (
        <Empty>No weekly limit windows to look ahead from yet.</Empty>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {lanes.map((lane) => (
            <Lane key={lane.provider} lane={lane} now={now} mark={mark} setMark={setMark} />
          ))}
        </div>
      )}
      {error !== undefined && (
        <p className="text-xs text-muted-foreground">
          How the windows got here isn't available, and accounts count as the same size. {error}
        </p>
      )}
    </DashCard>
  )
}

interface Reading {
  readonly now: number
  readonly mark: Mark | undefined
  readonly setMark: (mark: Mark | undefined) => void
}

function Lane(props: Reading & { lane: LaneData }) {
  const { lane, now } = props
  const { main, tracks } = lane
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [focus, setFocus] = useState<string | undefined>()
  const name = providerNames[lane.provider]
  const count = main.pool.members.length
  // Every track, once those left are all hidden ones.
  const shown = useMemo(() => {
    const visible = tracks.filter((track) => !hidden.has(track.pool.id))
    return visible.length === 0 ? tracks : visible
  }, [tracks, hidden])
  /** Shows or hides a track; the last one shown stays. */
  const toggle = (id: string) =>
    setHidden((last) => {
      const next = new Set(last)
      if (!next.delete(id) && shown.length > 1) next.add(id)
      return next
    })
  return (
    <section
      aria-label={`${name} runway`}
      className="@container py-5 first:pt-0 last:pb-0"
      data-tone={poolVerdict(main.pool, main.plan, now).tone}
    >
      <div className="grid grid-cols-[minmax(0,1fr)] items-center gap-x-6 gap-y-3 @min-[52rem]:grid-cols-[8.5rem_minmax(0,1fr)_15rem]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 @min-[52rem]:flex-col @min-[52rem]:items-start">
          <h3 className="flex items-center gap-2.5 text-base font-semibold">
            <ProviderMark provider={lane.provider} size={18} />
            {name}
          </h3>
          <span className="text-xs text-muted-foreground">
            {`${count} account${count === 1 ? "" : "s"}`}
          </span>
          {tracks.length > 1 && (
            <div
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a fieldset is for form fields
              role="group"
              aria-label={`${name} windows shown`}
              className="-ml-2 flex flex-wrap gap-1 @min-[52rem]:flex-col"
            >
              {tracks.map(({ pool, name: label, color }) => (
                <button
                  key={pool.id}
                  type="button"
                  aria-pressed={shown.some((track) => track.pool.id === pool.id)}
                  className={cn(
                    "flex w-max cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs transition outline-none hover:bg-foreground/5 focus-visible:ring-3 focus-visible:ring-ring/50",
                    hidden.has(pool.id) && "opacity-45",
                  )}
                  onPointerEnter={() => setFocus(pool.id)}
                  onPointerLeave={() => setFocus(undefined)}
                  onClick={() => toggle(pool.id)}
                >
                  <i
                    className="h-0.5 w-4 rounded-full"
                    style={{ background: color }}
                    aria-hidden="true"
                  />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <LaneChart
          {...props}
          name={name}
          shown={shown}
          // Pointing at a window that is hidden dims nothing.
          focus={shown.some((track) => track.pool.id === focus) ? focus : undefined}
        />
        <Verdict lane={lane} now={now} />
      </div>
    </section>
  )
}

/** Whether the pool lasts, how fast it is spent, and whether each per-model window lasts. */
function Verdict(props: { lane: LaneData; now: number }) {
  const { now } = props
  const { main, tracks, seats } = props.lane
  const { tone, head, sub } = poolVerdict(main.pool, main.plan, now)
  const burn = main.pool.burnPctPerDay
  return (
    <div className="flex flex-col gap-1.5 tabular-nums">
      <span className="flex items-center gap-2.5">
        <span className="relative flex size-2.5" aria-hidden="true">
          {tone === "bad" && (
            <span className="absolute inset-0 animate-ping rounded-full bg-danger motion-reduce:hidden" />
          )}
          <span
            className={cn(
              "relative size-2.5 rounded-full transition-colors duration-300",
              toneDot[tone],
            )}
          />
        </span>
        <b className={cn("text-lg font-semibold transition-colors duration-300", toneText[tone])}>
          {head}
        </b>
      </span>
      <span className="text-sm text-pretty text-muted-foreground">{sub}</span>
      {burn !== undefined && burn > 0 && (
        <span className="text-xs text-muted-foreground">
          Spending <b className="font-semibold text-foreground">{`${burn.toFixed(1)}%`}</b> a day
        </span>
      )}
      {tracks.slice(1).map(({ pool, plan, name }) => {
        const own = poolVerdict(pool, plan, now)
        return (
          <span key={pool.id} className="flex items-baseline gap-2 text-xs">
            <span
              className={cn("size-1.5 shrink-0 -translate-y-px rounded-full", toneDot[own.tone])}
              aria-hidden="true"
            />
            <span className={own.tone === "ok" ? "text-muted-foreground" : toneText[own.tone]}>
              {`${name}: ${own.head.charAt(0).toLowerCase()}${own.head.slice(1)}`}
              {(own.tone === "bad" || own.tone === "warn") && (
                <span className="block text-pretty text-muted-foreground">{own.sub}</span>
              )}
            </span>
          </span>
        )
      })}
      {seats.length > 0 && (main.plan.out ?? main.plan.paused) !== undefined && (
        <span className="text-xs text-pretty text-muted-foreground">
          {`While none is left, sessions go to ${labelsText(seats)}, which ${seats.length === 1 ? "pays" : "pay"} for each request.`}
        </span>
      )}
      {now - main.pool.asOf > STALE_MS && (
        <span className="text-xs text-muted-foreground">{asOfText(main.pool.asOf, now)}</span>
      )}
    </div>
  )
}

// --------------------------------------------------------------- the chart

const HEIGHT = 176
const MARGIN = { top: 22, right: 10, bottom: 22, left: 40 }

/**
 * Springs from what is on screen to new numbers. There is no entrance: the
 * lane uncovers the chart from the past to the future instead.
 */
const SPRING = motion({
  initial: false,
  transition: { type: "spring", stiffness: 180, damping: 26 },
})

/** Names a line's points by their place in it: a step has two at one time. */
const byIndex = (_: Level, { index }: { readonly index: number }) => index

/** `levels` that each stand until the next, from `from` on, as the corners of a line. */
const corners = (levels: ReadonlyArray<Level>, from: number): ReadonlyArray<Level> => {
  const standing = levels.findLast((level) => level.t <= from)
  const line: Array<Level> = standing === undefined ? [] : [{ t: from, leftPct: standing.leftPct }]
  for (const level of levels) {
    if (level.t <= from) continue
    const last = line.at(-1)
    if (last !== undefined) line.push({ t: level.t, leftPct: last.leftPct })
    line.push(level)
  }
  return line
}

/** Each local midnight from `from` to `to`, and the middle of each stretch between them. */
const daysOf = (from: number, to: number) => {
  const midnights: Array<number> = []
  const day = new Date(from)
  day.setHours(24, 0, 0, 0)
  while (day.getTime() < to) {
    midnights.push(day.getTime())
    day.setDate(day.getDate() + 1)
  }
  const edges = [from, ...midnights, to]
  const middles = edges.slice(1).map((edge, i) => (edge + (edges[i] ?? edge)) / 2)
  return { midnights, middles }
}

/** The share left on `track` at `t`: as it was, or as forecast. */
const readAt = ({ pool, plan }: Track, t: number, now: number) =>
  t <= now ? levelAt(pool.past, t, true) : levelAt(plan.levels, t, false)

/** The same for one of its accounts. */
const readAccountAt = ({ pool, plan }: Track, id: string, t: number, now: number) =>
  t <= now
    ? levelAt(pool.pastByAccount.get(id) ?? [], t, true)
    : levelAt(plan.byAccount.get(id) ?? [], t, false)

const shareText = (left: number | undefined) => (left === undefined ? "—" : pct(left / 100, 0))

function LaneChart(
  props: Reading & {
    lane: LaneData
    name: string
    shown: ReadonlyArray<Track>
    /** The track to bring forward, by window id. */
    focus: string | undefined
  },
) {
  const { lane, now, mark, setMark, shown, focus } = props
  const at = mark?.t
  /** Whether this lane is the one being read. */
  const reading = mark?.lane === lane.provider
  const { main } = lane
  const id = useId()
  const [ref, width, read] = useWidth<HTMLDivElement>(640)
  const from = now - PAST
  const to = now + AHEAD
  const { midnights, middles } = useMemo(() => daysOf(from, to), [from, to])
  const plotW = Math.max(1, width - MARGIN.left - MARGIN.right)
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom
  const x = (t: number) => MARGIN.left + ((t - from) / (to - from)) * plotW
  const y = (left: number) => MARGIN.top + (1 - left / 100) * plotH
  const showsMain = shown.includes(main)

  const definition = useMemo(() => {
    const strength = (track: Track) => (focus === undefined || focus === track.pool.id ? 1 : 0.25)
    return defineChart({
      marks: [
        ...(shown.includes(main)
          ? [
              areaY(corners(main.pool.past, from), {
                id: "past-fill",
                x: "t",
                // Both edges given, or the chart would stack the two levels a step has.
                y1: 0,
                y2: "leftPct",
                key: byIndex,
                fill: `url(#${id})`,
                fillOpacity: strength(main),
              }),
            ]
          : []),
        ...shown.flatMap((track) => [
          lineY(corners(track.pool.past, from), {
            id: `past-${track.pool.id}`,
            x: "t",
            y: "leftPct",
            key: byIndex,
            stroke: track.color,
            strokeWidth: 2,
            strokeOpacity: strength(track),
          }),
          lineY(track.plan.levels, {
            id: `ahead-${track.pool.id}`,
            x: "t",
            y: "leftPct",
            key: byIndex,
            stroke: track.color,
            strokeWidth: 2,
            strokeOpacity: strength(track),
            strokeDasharray: "2 4",
          }),
        ]),
      ],
      gradients: [
        {
          id,
          x1: 0,
          y1: 0,
          x2: 0,
          y2: 1,
          stops: [
            { offset: 0, color: main.color, opacity: 0.34 },
            { offset: 1, color: main.color, opacity: 0.02 },
          ],
        },
      ],
      scales: {
        x: {
          scale: scaleLinear().domain([from, to]),
          axis: {
            line: false,
            ticks: { values: middles, size: 0, format: (t: number) => weekdayText(t) },
            tickLabels: { thin: { minGap: 8 } },
          },
        },
        y: {
          scale: scaleLinear().domain([0, 100]),
          grid: { stroke: "currentColor", strokeOpacity: 0.22, strokeDasharray: "3 3" },
          axis: {
            line: false,
            ticks: { values: [0, 50, 100], size: 0, format: (left: number) => `${left}%` },
          },
        },
      },
      margin: MARGIN,
      focusRing: false,
      keyboard: false,
    })
  }, [shown, main, focus, id, from, to, middles])

  const point = (t: number) => setMark({ t: Math.min(to, Math.max(from, t)), lane: lane.provider })
  const leave = () => setMark(undefined)
  const pointAt = (event: PointerEvent<HTMLDivElement>) => {
    const px = event.clientX - event.currentTarget.getBoundingClientRect().left
    point(from + ((px - MARGIN.left) / plotW) * (to - from))
  }
  useOutsidePress(ref, reading, leave)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Alt or Cmd with an arrow goes back in the browser.
    if (event.altKey || event.metaKey || event.ctrlKey) return
    const steps: Record<string, number> = {
      ArrowLeft: (at ?? now) - 3 * HOUR,
      ArrowRight: (at ?? now) + 3 * HOUR,
      Home: from,
      End: to,
    }
    const next = steps[event.key]
    if (next === undefined) return
    event.preventDefault()
    point(next)
  }

  // When the first reading is from, unless there is no history to say.
  const first = main.pool.past.length > 1 ? (main.pool.past[0]?.t ?? from) : from
  const out = showsMain ? main.plan.out : undefined
  const when =
    at === undefined
      ? ""
      : `${weekdayText(at)}, ${dayText(at)}, ${timeText(at)}${at > now ? " · forecast" : ""}`
  return (
    // A chart the arrow keys move through: a focusable group.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={ref}
      className={cn(
        "relative w-full cursor-crosshair touch-pan-y outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50",
        CHART_INK,
      )}
      style={{ height: HEIGHT }}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- no element is a chart to step through
      role="group"
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      aria-label={`${props.name}: share left over time. Use the arrow keys to move through it.`}
      onPointerDown={pointAt}
      onPointerMove={pointAt}
      // A finger leaves as it lifts, which is when what it read can be seen.
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") leave()
      }}
      onKeyDown={onKeyDown}
      onBlur={leave}
    >
      {/* Drawn once its width is read, so it is uncovered at its own size. */}
      {read && (
        <div aria-hidden="true">
          <svg width={width} height={HEIGHT} className="absolute inset-0">
            <rect
              x={x(now)}
              y={MARGIN.top}
              width={x(to) - x(now)}
              height={plotH}
              fill="currentColor"
              fillOpacity={0.05}
            />
            {midnights.map((t) => (
              <line
                key={t}
                x1={x(t)}
                x2={x(t)}
                y1={MARGIN.top}
                y2={y(0)}
                stroke="currentColor"
                strokeOpacity={0.08}
              />
            ))}
          </svg>
          {out !== undefined && (
            <span
              // It fades in, but moves at once: the timing is not for its place.
              className="absolute animate-in transition-none bg-danger/15 bg-[repeating-linear-gradient(135deg,transparent_0_5px,color-mix(in_oklab,var(--danger)_30%,transparent)_5px_7px)] delay-900 duration-600 fill-mode-backwards fade-in"
              data-out=""
              style={{
                left: x(out.from),
                top: MARGIN.top,
                width: Math.max(2, x(Math.min(out.to, to)) - x(out.from)),
                height: plotH,
              }}
            />
          )}
          <div className="relative animate-uncover">
            <Chart
              definition={definition}
              renderer={SPRING}
              height={HEIGHT}
              initialWidth={width}
              tabIndex={-1}
              ariaLabel={`${props.name} runway`}
            />
          </div>
          <svg width={width} height={HEIGHT} className="absolute inset-0 overflow-visible">
            {showsMain &&
              main.plan.refills.map((refill) => (
                <line
                  key={`${refill.accountId}:${refill.t}`}
                  x1={x(refill.t)}
                  x2={x(refill.t)}
                  y1={MARGIN.top}
                  y2={y(0)}
                  stroke={main.color}
                  strokeOpacity={0.4}
                  strokeDasharray="1 4"
                />
              ))}
            <line
              x1={x(now)}
              x2={x(now)}
              y1={MARGIN.top - 4}
              y2={y(0)}
              stroke="var(--foreground)"
              strokeOpacity={0.7}
            />
            <text
              x={x(now)}
              y={MARGIN.top - 9}
              textAnchor="middle"
              fontSize={11}
              fontWeight={600}
              fill="var(--foreground)"
            >
              {`now ${wholePct(main.pool.leftPct)}%`}
            </text>
            {x(first) - x(from) > 130 && (
              <text
                x={x(first) - 8}
                y={y(50) - 6}
                textAnchor="end"
                fontSize={11}
                fill="currentColor"
              >
                {`Recorded since ${dayText(first)}`}
              </text>
            )}
            {shown.map((track) => (
              <Dot
                key={track.pool.id}
                x={x(now)}
                y={y(track.pool.leftPct)}
                color={track.color}
                lands
              />
            ))}
            {out !== undefined && <Dot x={x(out.from)} y={y(0)} color="var(--danger)" lands />}
            {at !== undefined && (
              <line
                x1={x(at)}
                x2={x(at)}
                y1={MARGIN.top}
                y2={y(0)}
                stroke="var(--foreground)"
                strokeOpacity={0.5}
                strokeDasharray="3 3"
              />
            )}
            {at !== undefined &&
              shown.map((track) => {
                const left = readAt(track, at, now)
                return left === undefined ? null : (
                  <Dot key={track.pool.id} x={x(at)} y={y(left)} color={track.color} />
                )
              })}
          </svg>
        </div>
      )}
      {at !== undefined && reading && (
        <ChartTip x={x(at)} width={width} top={MARGIN.top}>
          <span className="text-muted-foreground">{when}</span>
          {shown.map((track) => (
            <span key={track.pool.id} className="flex items-center gap-2">
              <i className="size-2 rounded-full" style={{ background: track.color }} />
              <b className="font-semibold tabular-nums">{shareText(readAt(track, at, now))}</b>
              <span className="text-muted-foreground">
                {track === main ? "pool left" : track.name}
              </span>
            </span>
          ))}
          {main.pool.members.length > 1 && (
            <span className="mt-1 flex flex-col gap-1 border-t border-border pt-1.5">
              {main.pool.members.map(({ account }) => (
                <span key={account.id} className="flex justify-between gap-4 tabular-nums">
                  <span className="text-muted-foreground">{account.label}</span>
                  {shareText(readAccountAt(main, account.id, at, now))}
                </span>
              ))}
            </span>
          )}
        </ChartTip>
      )}
      <span className="sr-only" aria-live="polite">
        {at === undefined || !reading
          ? ""
          : `${when}: ${shown.map((track) => `${track.name} ${shareText(readAt(track, at, now))}`).join(", ")}`}
      </span>
    </div>
  )
}

/** Calls `onPress` when, while `active`, something outside `ref`'s element is pressed. */
function useOutsidePress(ref: RefObject<HTMLElement | null>, active: boolean, onPress: () => void) {
  const latest = useRef(onPress)
  useEffect(() => {
    latest.current = onPress
  })
  useEffect(() => {
    if (!active) return
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && ref.current?.contains(event.target) === true) return
      latest.current()
    }
    document.addEventListener("pointerdown", onPointerDown)
    return () => document.removeEventListener("pointerdown", onPointerDown)
  }, [ref, active])
}

/** A point on a line; one that `lands` appears once the chart is uncovered. */
function Dot(props: { x: number; y: number; color: string; lands?: boolean }) {
  return (
    <circle
      className={props.lands === true ? "origin-center animate-land [transform-box:fill-box]" : ""}
      cx={props.x}
      cy={props.y}
      r={4.5}
      fill={props.color}
      stroke="var(--card)"
      strokeWidth={2}
    />
  )
}
