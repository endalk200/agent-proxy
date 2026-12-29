import { type ReactNode, useMemo, useState } from "react"

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "@/lib/utils"

import { Donut, hashOf, OTHER, seriesColor, SLOT_COUNT, type Slice } from "./charts.tsx"
import type { BreakdownRow, UsageRange } from "./daemon-api.ts"
import { DashCard, Empty, Pending } from "./DashCard.tsx"
import { compact, count, pct, usd } from "./format.ts"
import { rangeWords } from "./range.tsx"
import { Tip } from "./ui.tsx"
import type { UsageAnswer } from "./usage.tsx"

/** The breakdown cards the usage pages share: a range's usage split by one thing, as a donut or a table. */

/** A numeric column's cells: right-aligned, figures that line up. */
export const NUM = "text-right tabular-nums"
/** Roomy rows, the outer cells flush with the card's edges. */
export const CELL = "h-12 px-3 first:pl-0 last:pr-0"
export const HEAD =
  "h-10 px-3 font-mono text-xs font-normal text-muted-foreground first:pl-0 last:pr-0"

/** Pressed buttons that pick one of `options`, each a value and its label. */
export function Seg<A extends string>(props: {
  label: string
  options: ReadonlyArray<readonly [A, string]>
  value: A
  onChange: (value: A) => void
}) {
  return (
    <ToggleGroup
      aria-label={props.label}
      variant="outline"
      size="sm"
      spacing={0}
      value={[props.value]}
      onValueChange={(next) => {
        const picked = props.options.find(([value]) => next.includes(value))
        if (picked !== undefined) props.onChange(picked[0])
      }}
    >
      {props.options.map(([value, text]) => (
        <ToggleGroupItem key={value} value={value} className="px-3">
          {text}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

/** A breakdown row's equivalent cost: "Unpriced", or the cost with a mark when partly unpriced. */
function CostCell(props: { row: BreakdownRow }) {
  if (props.row.costUsd === null) {
    return (
      <Tip label="No known list price, so these tokens are left out of the equivalent cost.">
        <span
          className="cursor-help text-muted-foreground underline decoration-dotted underline-offset-4"
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus says why
          tabIndex={0}
        >
          Unpriced
        </span>
      </Tip>
    )
  }
  return (
    <span>
      {usd(props.row.costUsd)}
      {props.row.partlyUnpriced && (
        <Tip label="Some of these tokens are from an unpriced model, left out of the equivalent cost.">
          <span
            className="ml-0.5 cursor-help text-warning"
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus says why
            tabIndex={0}
            aria-label="partly unpriced"
          >
            *
          </span>
        </Tip>
      )}
    </span>
  )
}

/** What a breakdown measures its rows in. */
type Measure = "tokens" | "cost"

const MEASURES: ReadonlyArray<readonly [Measure, string]> = [
  ["tokens", "Tokens"],
  ["cost", "Cost"],
]

const measureWords: Readonly<Record<Measure, string>> = {
  tokens: "tokens",
  cost: "equivalent cost",
}

const measureText: Readonly<Record<Measure, (n: number) => string>> = {
  tokens: compact,
  cost: usd,
}

/** A breakdown row measured one way: its value (null when unpriced) and share of the whole. */
interface Measured {
  readonly row: BreakdownRow
  readonly value: number | null
  readonly share: number | null
}

/** `rows` by `measure`, largest first; rows with no price last, in cost, and after them those `isLast` picks. */
const measureRows = (
  rows: ReadonlyArray<BreakdownRow>,
  measure: Measure,
  isLast: (row: BreakdownRow) => boolean = () => false,
) => {
  const valueOf = (row: BreakdownRow) => (measure === "tokens" ? row.totalTokens : row.costUsd)
  const total = rows.reduce((sum, row) => sum + (valueOf(row) ?? 0), 0)
  return rows
    .map((row): Measured => {
      const value = valueOf(row)
      return { row, value, share: value === null || total === 0 ? null : value / total }
    })
    .toSorted(
      (a, b) => Number(isLast(a.row)) - Number(isLast(b.row)) || (b.value ?? -1) - (a.value ?? -1),
    )
}

/** The donut's slices: at most six, any past the fifth folded into one grey Other. */
const MAX_SLICES = 6
const OTHER_SLICE = "other"

const slicesOf = (
  measured: ReadonlyArray<Measured>,
  { label, color, isLast = () => false }: BreakdownKind,
): { slices: ReadonlyArray<Slice>; folded: ReadonlyArray<Measured> } => {
  const all = measured.filter((item) => (item.value ?? 0) > 0)
  // Never folded: what is not known is not one more small row.
  const last = all.filter((item) => isLast(item.row))
  const shown = all.filter((item) => !isLast(item.row))
  const room = MAX_SLICES - last.length
  const kept = shown.length > room ? shown.slice(0, room - 1) : shown
  const folded = shown.slice(kept.length)
  const sliceOf = (item: Measured): Slice => ({
    key: item.row.key,
    label: label(item.row),
    value: item.value ?? 0,
    share: item.share ?? 0,
    color: color(item.row),
  })
  const slices = kept.map(sliceOf)
  if (folded.length > 0) {
    slices.push({
      key: OTHER_SLICE,
      label: `Other (${folded.length})`,
      value: folded.reduce((sum, item) => sum + (item.value ?? 0), 0),
      share: folded.reduce((sum, item) => sum + (item.share ?? 0), 0),
      color: seriesColor(OTHER),
    })
  }
  return { slices: [...slices, ...last.map(sliceOf)], folded }
}

/** How a breakdown names, colours and opens its rows. */
export interface BreakdownKind {
  readonly id: string
  readonly title: string
  /** The table's first column. */
  readonly noun: string
  readonly label: (row: BreakdownRow) => string
  readonly color: (row: BreakdownRow) => string
  readonly renderName: (row: BreakdownRow) => ReactNode
  /** The props of a row that stands for `row`: an account's opens its sheet. */
  readonly rowProps?: (row: BreakdownRow) => React.HTMLAttributes<HTMLElement> & {
    "data-account-row"?: string
    "data-state"?: string | undefined
  }
  /** Adds a Requests column. */
  readonly requests?: boolean
  /** Rows that come after every other, whatever their size, such as Unknown. */
  readonly isLast?: (row: BreakdownRow) => boolean
}

/**
 * A breakdown card: the range's usage split by account or by model, measured
 * in tokens or equivalent cost, as a donut beside its legend or as a table.
 */
export function BreakdownCard(props: {
  kind: BreakdownKind
  answer: UsageAnswer<{ readonly rows: ReadonlyArray<BreakdownRow> }>
  range: UsageRange
  /** What the usage is narrowed to, after the range: "in agent-proxy". */
  within?: string | undefined
  /** Shows the table first. */
  tableFirst?: boolean
}) {
  const { kind } = props
  const [measure, setMeasure] = useState<Measure>("tokens")
  const [asTable, setAsTable] = useState(props.tableFirst === true)
  const words = [rangeWords(props.range), props.within].filter((part) => part !== undefined)
  const rows = props.answer.data?.rows
  // Kept while the rows and measure hold, so the donut is not redrawn mid-sweep.
  const measured = useMemo(
    () => (rows === undefined ? undefined : measureRows(rows, measure, kind.isLast)),
    [rows, measure, kind],
  )
  return (
    <DashCard
      id={kind.id}
      title={kind.title}
      sub={`Share of ${measureWords[measure]}, ${words.join(", ")}`}
      action={
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Seg
            label={`Measure ${kind.title.toLowerCase()} in`}
            options={MEASURES}
            value={measure}
            onChange={setMeasure}
          />
          <Seg
            label={`Show ${kind.title.toLowerCase()} as`}
            options={[
              ["chart", "Chart"],
              ["table", "Table"],
            ]}
            value={asTable ? "table" : "chart"}
            onChange={(shown) => setAsTable(shown === "table")}
          />
        </div>
      }
    >
      {measured === undefined ? (
        <Pending error={props.answer.error} short />
      ) : measured.length === 0 ? (
        <Empty>No requests in {words.join(", ")}.</Empty>
      ) : asTable ? (
        <BreakdownTable kind={kind} measured={measured} measure={measure} />
      ) : (
        <BreakdownChart kind={kind} measured={measured} measure={measure} range={props.range} />
      )}
    </DashCard>
  )
}

/** The donut, the total in its hole, beside a legend with each slice's value and share. */
function BreakdownChart(props: {
  kind: BreakdownKind
  measured: ReadonlyArray<Measured>
  measure: Measure
  range: UsageRange
}) {
  const { kind, measure } = props
  const [active, setActive] = useState<string | undefined>()
  const { slices, folded } = useMemo(() => slicesOf(props.measured, kind), [props.measured, kind])
  // In cost, what the donut leaves out: rows with no price at all, and rows
  // whose cost leaves out an unpriced model's tokens.
  const leftOut = (rows: ReadonlyArray<Measured>) =>
    rows.map((item) => kind.label(item.row)).join(", ")
  const unpriced = props.measured.filter((item) => item.value === null)
  const partly = props.measured.filter((item) => item.value !== null && item.row.partlyUnpriced)
  const note = [
    unpriced.length > 0 ? `Left out, with no known list price: ${leftOut(unpriced)}.` : "",
    partly.length > 0 ? `Partly left out: ${leftOut(partly)}.` : "",
  ]
    .filter((sentence) => sentence !== "")
    .join(" ")
  if (slices.length === 0) {
    return <Empty>No priced usage in {rangeWords(props.range)}.</Empty>
  }
  const text = measureText[measure]
  const hovered = slices.find((slice) => slice.key === active)
  const total = slices.reduce((sum, slice) => sum + slice.value, 0)
  const byKey = new Map(props.measured.map((item) => [item.row.key, item.row] as const))
  return (
    // The donut sits beside its legend when the card has room, above it when not.
    <div className="@container flex flex-1 flex-col justify-center">
      <div className="flex flex-col items-center gap-6 @min-[30rem]:flex-row">
        <Donut
          slices={slices}
          size={192}
          label={`${kind.title} by ${measureWords[measure]}`}
          active={active}
          onActive={setActive}
        >
          {hovered === undefined ? (
            <>
              <b className="text-xl font-semibold tabular-nums">{text(total)}</b>
              <span className="text-xs text-muted-foreground">{measureWords[measure]}</span>
            </>
          ) : (
            <>
              <b className="text-xl font-semibold tabular-nums">{pct(hovered.share)}</b>
              <span className="max-w-full truncate text-xs">{hovered.label}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {text(hovered.value)}
              </span>
            </>
          )}
        </Donut>
        <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
          <ul
            className="flex flex-col"
            aria-label={`${kind.title} by ${measureWords[measure]}`}
            onPointerLeave={() => setActive(undefined)}
          >
            {slices.map((slice) => {
              const row = byKey.get(slice.key)
              return (
                <li
                  key={slice.key}
                  {...(row === undefined ? {} : kind.rowProps?.(row))}
                  className={cn(
                    "flex h-10 items-center gap-3 border-b border-border/60 text-sm transition-opacity last:border-0",
                    row !== undefined && kind.rowProps !== undefined && "cursor-pointer",
                    active !== undefined && active !== slice.key && "opacity-45",
                  )}
                  title={
                    row === undefined
                      ? folded.map((item) => kind.label(item.row)).join(", ")
                      : undefined
                  }
                  onPointerEnter={() => setActive(slice.key)}
                >
                  <i
                    className="size-2.5 shrink-0 rounded-[2px]"
                    style={{ background: slice.color }}
                    aria-hidden="true"
                  />
                  <span className="flex min-w-0 flex-1">
                    {row === undefined ? slice.label : kind.renderName(row)}
                  </span>
                  <span className="tabular-nums">
                    {measure === "cost" && row !== undefined ? (
                      <CostCell row={row} />
                    ) : (
                      text(slice.value)
                    )}
                  </span>
                  <span className="w-12 text-right font-mono text-xs text-muted-foreground">
                    {pct(slice.share, 0)}
                  </span>
                </li>
              )
            })}
          </ul>
          {measure === "cost" && note !== "" && (
            <p className="text-xs text-muted-foreground">{note}</p>
          )}
        </div>
      </div>
    </div>
  )
}

/** Every row of a breakdown, largest first by the card's measure. */
function BreakdownTable(props: {
  kind: BreakdownKind
  measured: ReadonlyArray<Measured>
  measure: Measure
}) {
  const { kind, measure } = props
  // Requests only where the card has room for a fifth column.
  const REQUESTS = "hidden @min-[32rem]:table-cell"
  return (
    <div className="@container">
      <Table aria-labelledby={kind.id}>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className={HEAD}>
              {kind.noun}
            </TableHead>
            {kind.requests === true && (
              <TableHead scope="col" className={cn(HEAD, NUM, REQUESTS)}>
                Requests
              </TableHead>
            )}
            <TableHead
              scope="col"
              className={cn(HEAD, NUM, measure === "tokens" && "text-foreground")}
            >
              Tokens
            </TableHead>
            <TableHead
              scope="col"
              className={cn(HEAD, NUM, measure === "cost" && "text-foreground")}
            >
              Equivalent cost
            </TableHead>
            <TableHead scope="col" className={cn(HEAD, NUM)}>
              Share
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.measured.map(({ row, share }) => {
            const own = kind.rowProps?.(row)
            return (
              <TableRow
                key={row.key}
                {...own}
                className={cn(own?.onClick !== undefined && "cursor-pointer")}
              >
                <TableHead scope="row" className={cn(CELL, "max-w-56")}>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <i
                      className="size-2.5 shrink-0 rounded-[2px]"
                      style={{ background: kind.color(row) }}
                      aria-hidden="true"
                    />
                    {kind.renderName(row)}
                  </span>
                </TableHead>
                {kind.requests === true && (
                  <TableCell className={cn(CELL, NUM, REQUESTS)}>
                    {count(row.requests.total)}
                  </TableCell>
                )}
                <TableCell className={cn(CELL, NUM)}>{compact(row.totalTokens)}</TableCell>
                <TableCell className={cn(CELL, NUM)}>
                  <CostCell row={row} />
                </TableCell>
                <TableCell className={cn(CELL, NUM, "text-muted-foreground")}>
                  {share === null ? "—" : pct(share)}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

const MODELS: BreakdownKind = {
  id: "usage-models",
  title: "Models",
  noun: "Model",
  label: (row) => row.key,
  color: (row) => seriesColor(row.key),
  renderName: (row) => <span className="truncate">{row.key}</span>,
}

export function ModelsCard(props: {
  answer: UsageAnswer<{ readonly rows: ReadonlyArray<BreakdownRow> }>
  range: UsageRange
  within?: string | undefined
}) {
  return <BreakdownCard kind={MODELS} {...props} />
}

/**
 * A colour slot for each of `ids`: the one its id hashes to, or the next free
 * one when an id before it holds that. The first few never share one, and in
 * an order that outlasts the numbers shown an id keeps its own.
 */
export const colorSlots = (ids: ReadonlyArray<string>): ReadonlyMap<string, number> => {
  const slots = new Map<string, number>()
  const taken = new Set<number>()
  for (const id of ids) {
    let slot = hashOf(id) % SLOT_COUNT
    for (let tries = 1; taken.has(slot) && tries < SLOT_COUNT; tries++) {
      slot = (slot + 1) % SLOT_COUNT
    }
    taken.add(slot)
    slots.set(id, slot)
  }
  return slots
}
