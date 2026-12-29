import { ArrowRight, TriangleAlert } from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"

import { PageContent, PageHeader } from "@/components/page"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { cn } from "@/lib/utils"

import {
  BreakdownCard,
  type BreakdownKind,
  CELL,
  colorSlots,
  HEAD,
  ModelsCard,
  NUM,
  Seg,
} from "./breakdown.tsx"
import {
  Legend,
  OTHER,
  SegBar,
  seriesColor,
  slotColor,
  Sparkline,
  StackedColumns,
  useHeight,
  bucketTotals,
  foldTail,
  metricText,
} from "./charts.tsx"
import {
  type Account,
  type AccountList,
  type AccountStatus,
  type BreakdownAccount,
  type BreakdownRow,
  type SeriesMetric,
  totalTokens,
  type UsageRange,
  type UsageSeries,
  type UsageSummary,
} from "./daemon-api.ts"
import { DashCard, Empty, Pending } from "./DashCard.tsx"
import { ago, bucketText, compact, count, pct, usd } from "./format.ts"
import { LimitCell, type WindowColumn, windowColumns, visibleLimits } from "./limits.tsx"
import { accountsOf, statusLabels } from "./model.ts"
import { RangePicker, rangeWords, useRange } from "./range.tsx"
import { pageLink, setSearchParams, useSearchParam } from "./route.ts"
import { ProviderMark, Tip } from "./ui.tsx"
import { rangeKey, type UsageAnswer, useUsage, useUsageQuery } from "./usage.tsx"
import { useNow } from "./useDaemon.ts"

export interface DashboardProps {
  /** Undefined until the daemon first answers. */
  readonly list: AccountList | undefined
  readonly reachable: boolean
  readonly openId: string | undefined
  readonly openAccount: (account: Account) => void
}

/**
 * The usage dashboard at `/`: what went through the proxy over a range the
 * owner picks, and how much of each account's limit windows is used. A row
 * of KPI cards, then the token trend beside models, then limit windows and
 * accounts at full width.
 */
export function DashboardPage(props: DashboardProps) {
  const range = useRange()
  return (
    <>
      <PageHeader
        title="Dashboard"
        description="What went through the proxy, and how much of each plan's limit windows is used."
        actions={
          <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3">
            <LiveMarker list={props.list} reachable={props.reachable} />
            {/* On the narrowest phones the presets scroll within their own box, not the page. */}
            <div className="-m-1 max-w-full overflow-x-auto p-1">
              <RangePicker range={range} />
            </div>
          </div>
        }
      />
      {props.list !== undefined && (
        <PageContent stale={!props.reachable}>
          <CardGrid {...props} list={props.list} range={range} />
        </PageContent>
      )}
    </>
  )
}

/** When the last request finished: the latest the stream reported, or the latest an account served. */
function LiveMarker(props: { list: AccountList | undefined; reachable: boolean }) {
  const { lastRecorded } = useUsage()
  const now = useNow(1000)
  const lastUsed = Math.max(
    lastRecorded?.at ?? 0,
    ...(props.list?.accounts.map((account) =>
      account.lastUsedAt === null ? 0 : Date.parse(account.lastUsedAt),
    ) ?? []),
  )
  const seconds = Math.max(0, Math.round((now - lastUsed) / 1000))
  const sub =
    lastUsed === 0
      ? "no requests yet"
      : seconds < 60
        ? `last request ${seconds}s ago`
        : `last request ${ago(lastUsed, now)}`
  return (
    <span className="inline-flex items-center gap-2 text-sm font-medium whitespace-nowrap">
      <span className="relative flex size-2" aria-hidden="true">
        {props.reachable && lastRecorded !== undefined && (
          // A ring that spreads once each time a request finishes.
          <span
            key={lastRecorded.at}
            className="absolute inset-0 animate-ping rounded-full bg-success [animation-iteration-count:1] motion-reduce:hidden"
          />
        )}
        <span
          className={cn(
            "relative size-2 rounded-full",
            props.reachable ? "bg-success" : "bg-muted-foreground",
          )}
        />
      </span>
      {props.reachable ? "Live" : "Offline"}
      <span className="text-xs font-normal text-muted-foreground tabular-nums">· {sub}</span>
    </span>
  )
}

// --------------------------------------------------------------------- KPIs

/** Token kinds, cheapest per token to dearest: on the dark surface, dearer kinds stand out more. */
export const TOKEN_KINDS = [
  { key: "uncached", name: "Uncached input", color: "#5f7fa3" },
  { key: "cacheRead", name: "Cache read", color: "#3b4a5a" },
  { key: "cacheWrite", name: "Cache write", color: "#9dbde3" },
  { key: "output", name: "Output", color: "#ededdb" },
] as const

interface Kpi {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly sub: ReactNode
  readonly extra?: ReactNode
  readonly spark: ReadonlyArray<number | null>
  readonly sparkFormat: (value: number) => string
  /** Counts start their axis at zero; rates fit it to the data. */
  readonly zero: boolean
}

/** "1 model unpriced", with which, flagged. */
export function UnpricedFlag(props: { models: ReadonlyArray<string> }) {
  const n = props.models.length
  if (n === 0) return null
  return (
    <Tip
      label={`${props.models.join(", ")} ${n === 1 ? "has" : "have"} no known list price, so ${n === 1 ? "its" : "their"} tokens are left out of this total.`}
    >
      <Badge className="cursor-help bg-warning/15 text-warning" tabIndex={0}>
        <TriangleAlert />
        {n} model{n === 1 ? "" : "s"} unpriced
      </Badge>
    </Tip>
  )
}

const kpisOf = (summary: UsageSummary): ReadonlyArray<Kpi> => {
  const { requests, tokens } = summary
  const input = tokens.uncached + tokens.cacheRead + tokens.cacheWrite
  const successRate = requests.total === 0 ? null : requests.success / requests.total
  return [
    {
      id: "requests",
      label: "Requests",
      value: count(requests.total),
      sub: (
        <span className="inline-flex items-center gap-2 font-medium tabular-nums">
          <span className="size-2 rounded-full bg-success" aria-hidden="true" />
          {successRate === null ? "—" : pct(successRate)} success
        </span>
      ),
      extra: (
        <span className="text-xs text-muted-foreground tabular-nums">
          {count(requests.failed)} failed · {count(requests.limited)} limited ·{" "}
          {count(requests.incomplete)} incomplete
        </span>
      ),
      spark: summary.spark.map((point) => point.requests),
      sparkFormat: (v) => `${count(v)} requests`,
      zero: true,
    },
    {
      id: "tokens",
      label: "Tokens",
      value: compact(totalTokens(tokens)),
      sub: (
        <SegBar
          label="Tokens by kind"
          parts={TOKEN_KINDS.map((kind) => ({
            key: kind.name,
            value: tokens[kind.key],
            color: kind.color,
          }))}
        />
      ),
      extra: (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
            {TOKEN_KINDS.map((kind) => (
              <div key={kind.key} className="flex min-w-0 flex-col gap-0.5">
                <dt className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  <i
                    className="size-2 shrink-0 rounded-[2px]"
                    style={{ background: kind.color }}
                    aria-hidden="true"
                  />
                  <span className="truncate">{kind.name}</span>
                </dt>
                <dd className="pl-3.5 text-sm font-medium tabular-nums">
                  {compact(tokens[kind.key])}
                </dd>
              </div>
            ))}
          </dl>
          {tokens.reasoning > 0 && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              Output includes {compact(tokens.reasoning)} reasoning
            </p>
          )}
        </>
      ),
      spark: summary.spark.map((point) => point.tokens),
      sparkFormat: (v) => `${compact(v)} tokens`,
      zero: true,
    },
    {
      id: "cache",
      label: "Cache hit rate",
      value: summary.cacheHitRate === null ? "—" : pct(summary.cacheHitRate),
      sub: (
        <span className="text-muted-foreground">
          {compact(tokens.cacheRead)} read from cache of {compact(input)} input
        </span>
      ),
      spark: summary.spark.map((point) => point.cacheHitRate),
      sparkFormat: (v) => `${pct(v)} hit rate`,
      zero: false,
    },
    {
      id: "cost",
      label: "Equivalent cost",
      value: usd(summary.costUsd),
      sub: <span className="text-muted-foreground">At API list prices; your plans are flat.</span>,
      extra:
        summary.unpricedModels.length === 0 ? undefined : (
          <UnpricedFlag models={summary.unpricedModels} />
        ),
      spark: summary.spark.map((point) => point.costUsd),
      sparkFormat: usd,
      zero: true,
    },
  ]
}

const KPI_GRID = "grid gap-x-10 border-border sm:grid-cols-2 xl:grid-cols-4 xl:border-t"

function KpiRow(props: { answer: UsageAnswer<UsageSummary>; range: UsageRange }) {
  const summary = props.answer.data
  if (summary === undefined) {
    return props.answer.error === undefined ? (
      <div className={cn(KPI_GRID, "gap-y-6 pt-7")}>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-56" />
        ))}
      </div>
    ) : (
      <Card role="alert" className="text-muted-foreground">
        Usage isn't available. {props.answer.error}
      </Card>
    )
  }
  const times = summary.spark.map((point) => point.t)
  const step = (times[1] ?? 0) - (times[0] ?? 0)
  return (
    <div className={KPI_GRID}>
      {kpisOf(summary).map((kpi) => (
        <section key={kpi.id} aria-label={kpi.label} className="min-w-0">
          <Card className="h-full gap-0 xl:border-t-0">
            <CardContent className="flex h-full flex-col gap-3">
              <h2 className="text-sm font-medium text-muted-foreground">{kpi.label}</h2>
              <div className="text-4xl leading-none font-semibold tracking-[-0.03em]">
                {kpi.value}
              </div>
              <div className="min-h-5 text-sm">{kpi.sub}</div>
              {kpi.extra !== undefined && <div className="min-w-0">{kpi.extra}</div>}
              <div className="mt-auto pt-3">
                <Sparkline
                  values={kpi.spark}
                  times={times}
                  bucketMs={step > 0 ? step : 3_600_000}
                  format={kpi.sparkFormat}
                  zero={kpi.zero}
                  label={`${kpi.label} over ${rangeWords(props.range)}`}
                />
              </div>
            </CardContent>
          </Card>
        </section>
      ))}
    </div>
  )
}

// ------------------------------------------------------------ shared pieces

/** An account's status as a small square: green serving, amber cooling, red signed out, hollow off. */
const statusDot: Readonly<Record<AccountStatus | "removed", string>> = {
  active: "bg-success",
  "cooling-down": "bg-warning",
  "needs-sign-in": "bg-danger",
  "subscription-unavailable": "bg-danger",
  disabled: "ring-1 ring-inset ring-muted-foreground",
  unknown: "ring-1 ring-inset ring-muted-foreground",
  removed: "ring-1 ring-inset ring-muted-foreground",
}

function AccountName(props: { account: Account }) {
  const { account } = props
  return (
    <span className="inline-flex min-w-0 items-center gap-2.5">
      <span
        className={cn("size-2 shrink-0 rounded-full", statusDot[account.status])}
        aria-hidden="true"
      />
      <span className="truncate font-medium group-hover/rowlink:underline group-hover/rowlink:underline-offset-4">
        {account.label}
      </span>
      <span className="sr-only">, {statusLabels[account.status]}</span>
    </span>
  )
}

/** A button that opens an account's sheet, drawn as the account's name. */
function RowLink(props: {
  account: Account
  onOpen: (event: React.MouseEvent) => void
  withRowMarker?: boolean
}) {
  return (
    <button
      type="button"
      className="group/rowlink inline-flex min-w-0 cursor-pointer items-center rounded-sm text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      data-account-row={props.withRowMarker === true ? "" : undefined}
      data-opens-sheet={props.account.id}
      onClick={props.onOpen}
    >
      <AccountName account={props.account} />
    </button>
  )
}

/**
 * The name of each account `list` has held while the page was open, as it
 * last held it. A breakdown loaded before an account was renamed and then
 * removed still names it as it was, until usage loads it again; this names
 * it as it was when removed.
 */
function useLastNames(list: AccountList): ReadonlyMap<string, BreakdownAccount> {
  const [names, setNames] = useState<ReadonlyMap<string, BreakdownAccount>>(new Map())
  const [seen, setSeen] = useState<AccountList | undefined>()
  if (seen !== list) {
    setSeen(list)
    setNames((last) => {
      const next = new Map(last)
      for (const { id, provider, label, email, plan } of list.accounts) {
        next.set(id, { provider, label, email, plan, removedAt: null })
      }
      return next
    })
  }
  return names
}

/** An account no longer held, by the name the daemon last knew it by, if it knew one. */
function RemovedAccountName(props: { account: BreakdownRow["account"] }) {
  const { account } = props
  if (account === null) {
    return (
      <span className="inline-flex items-center gap-2.5 text-muted-foreground italic">
        <span
          className={cn("size-2 shrink-0 rounded-full", statusDot.removed)}
          aria-hidden="true"
        />
        <span>Removed account</span>
      </span>
    )
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-2.5" title={account.email}>
      <ProviderMark provider={account.provider} size={14} />
      <span className={cn("size-2 shrink-0 rounded-full", statusDot.removed)} aria-hidden="true" />
      <span className="truncate text-muted-foreground italic">{account.label}</span>
      <Badge variant="outline" className="text-muted-foreground">
        Removed
      </Badge>
    </span>
  )
}

const bucketWords = (ms: number) =>
  ms >= 86_400_000
    ? "day"
    : ms === 3_600_000
      ? "hour"
      : ms > 3_600_000
        ? `${ms / 3_600_000} hours`
        : `${ms / 60_000} minutes`

// ---------------------------------------------------------------- the grid

/** Keeps the trend's metric in the address; cost, the default, leaves it out. */
const setMetric = (metric: SeriesMetric) =>
  setSearchParams({ metric: metric === "cost" ? undefined : metric })

function CardGrid(props: DashboardProps & { list: AccountList; range: UsageRange }) {
  const { list, range } = props
  const { throttle } = useUsage()
  const key = rangeKey(range)
  const summary = useUsageQuery(
    `summary:${key}`,
    (client, tz) => client.usageSummary({ range, tz }),
    throttle.kpis,
  )
  // The trend in equivalent cost unless the address says tokens.
  const metric: SeriesMetric = useSearchParam("metric") === "tokens" ? "tokens" : "cost"
  const series = useUsageQuery(
    `series:${metric}:${key}`,
    (client, tz) => client.usageSeries({ range, tz }, metric),
    throttle.charts,
  )
  const byModel = useUsageQuery(
    `models:${key}`,
    (client, tz) => client.usageBreakdown({ range, tz }, "model"),
    throttle.charts,
  )
  const byAccount = useUsageQuery(
    `accounts:${key}`,
    (client, tz) => client.usageBreakdown({ range, tz }, "account"),
    throttle.charts,
  )
  const loading = summary.stale || series.stale || byModel.stale || byAccount.stale
  return (
    <div
      className={cn("flex flex-col gap-6 transition-opacity", loading && "opacity-75")}
      aria-busy={loading}
    >
      <KpiRow answer={summary} range={range} />
      <TrendCard answer={series} range={range} metric={metric} setMetric={setMetric} />
      <div className="grid gap-x-12 gap-y-6 xl:grid-cols-2">
        <AccountsCard
          answer={byAccount}
          range={range}
          list={list}
          openId={props.openId}
          openAccount={props.openAccount}
        />
        <ModelsCard answer={byModel} range={range} />
      </div>
      <LimitsCard list={list} openAccount={props.openAccount} />
    </div>
  )
}

function TrendCard(props: {
  answer: UsageAnswer<UsageSeries>
  range: UsageRange
  metric: SeriesMetric
  setMetric: (metric: SeriesMetric) => void
}) {
  const answered = props.answer.data
  const [asTable, setAsTable] = useState(false)
  // The answer on screen, which can be the other metric's while this one loads.
  const metric = answered?.metric ?? props.metric
  const folded = answered === undefined ? undefined : foldTail(answered)
  const series = folded?.series
  return (
    <DashCard
      id="dash-trend"
      title="Token trend"
      sub={`${metric === "cost" ? "Equivalent cost" : "Tokens"} per ${series === undefined ? "bucket" : bucketWords(series.bucketMs)} by model, ${rangeWords(props.range)}`}
      action={
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Seg
            label="Measure token trend in"
            options={[
              ["cost", "Cost"],
              ["tokens", "Tokens"],
            ]}
            value={props.metric}
            onChange={props.setMetric}
          />
          <Seg
            label="Show token trend as"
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
      {series === undefined ? (
        <Pending error={props.answer.error} />
      ) : series.keys.length === 0 ? (
        <Empty tall>
          {metric === "cost" ? "No priced usage" : "No tokens"} in {rangeWords(props.range)}.
        </Empty>
      ) : (
        <>
          <Legend keys={series.keys} others={folded?.others ?? []} label="Models" />
          {asTable ? <TrendTable series={series} /> : <TrendChart series={series} />}
        </>
      )}
    </DashCard>
  )
}

/**
 * The trend's columns, as tall as the card lets them be. The chart sits in an
 * absolute box so its own height never feeds back into the card's.
 */
function TrendChart(props: { series: UsageSeries }) {
  const [ref, height] = useHeight<HTMLDivElement>(288)
  return (
    <div ref={ref} className="relative min-h-72 flex-1">
      <div className="absolute inset-0">
        <StackedColumns series={props.series} height={height} label="Token trend by model" />
      </div>
    </div>
  )
}

/** The token trend as a table: one row per bucket with any of the metric. */
function TrendTable(props: { series: UsageSeries }) {
  const { series } = props
  const { value } = metricText[series.metric]
  const totals = bucketTotals(series)
  return (
    <div className="max-h-80 overflow-y-auto">
      <Table aria-label="Token trend by model">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className={HEAD}>
              When
            </TableHead>
            {series.keys.map((model) => (
              <TableHead key={model} scope="col" className={cn(HEAD, NUM)}>
                {model}
              </TableHead>
            ))}
            <TableHead scope="col" className={cn(HEAD, NUM)}>
              Total
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {series.buckets.map((bucket, i) =>
            (totals[i] ?? 0) === 0 ? null : (
              <TableRow key={bucket.t}>
                <TableHead scope="row" className={cn(CELL, "font-normal")}>
                  {bucketText(bucket.t, series.bucketMs)}
                </TableHead>
                {series.keys.map((model) => (
                  <TableCell key={model} className={cn(CELL, NUM)}>
                    {value(bucket.values[model] ?? 0)}
                  </TableCell>
                ))}
                <TableCell className={cn(CELL, NUM, "font-medium")}>
                  {value(totals[i] ?? 0)}
                </TableCell>
              </TableRow>
            ),
          )}
        </TableBody>
      </Table>
    </div>
  )
}

function LimitsCard(props: { list: AccountList; openAccount: (account: Account) => void }) {
  const { limits } = useUsage()
  const now = useNow(15_000)
  // One table for every pool: a column per window any account reports, and
  // on each row a blank where its provider has no such window, so a dash
  // still means "not read yet".
  const rows = props.list.pools.flatMap((pool) => {
    const accounts = accountsOf(props.list, pool.provider)
    const own = new Set(
      windowColumns(accounts.map((account) => visibleLimits(account, limits))).map(
        (column) => column.id,
      ),
    )
    return accounts.map((account) => ({ account, own }))
  })
  const columns = windowColumns(rows.map((row) => visibleLimits(row.account, limits)))
  return (
    <DashCard
      id="dash-limits"
      title="Limit windows"
      sub="Share left of each window, and when it resets"
      action={
        <a className={buttonVariants({ variant: "ghost", size: "sm" })} {...pageLink("accounts")}>
          Accounts <ArrowRight />
        </a>
      }
    >
      <Table className="min-w-[36rem] table-fixed" aria-labelledby="dash-limits">
        <colgroup>
          <col className="w-40 md:w-60" />
          {columns.map((column) => (
            <col key={column.id} />
          ))}
        </colgroup>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className={HEAD}>
              Account
            </TableHead>
            {columns.map((column) => (
              <TableHead key={column.id} scope="col" className={cn(HEAD, "pr-8")}>
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <LimitRow
              key={row.account.id}
              account={row.account}
              columns={columns}
              own={row.own}
              now={now}
              openAccount={props.openAccount}
            />
          ))}
        </TableBody>
      </Table>
    </DashCard>
  )
}

function LimitRow(props: {
  account: Account
  columns: ReadonlyArray<WindowColumn>
  /** The windows the account's provider has; the other columns stay blank. */
  own: ReadonlySet<string>
  now: number
  openAccount: (account: Account) => void
}) {
  const { account } = props
  const { limits } = useUsage()
  const windows = visibleLimits(account, limits)?.windows
  return (
    <TableRow className="hover:bg-transparent">
      <TableHead scope="row" className="h-16 px-3 pl-0">
        <span className="inline-flex min-w-0 items-center gap-2.5">
          <ProviderMark provider={account.provider} size={14} />
          <RowLink account={account} withRowMarker onOpen={() => props.openAccount(account)} />
        </span>
      </TableHead>
      {props.columns.map((column) => (
        <TableCell key={column.id} className="h-16 px-3 pr-8 whitespace-normal">
          {props.own.has(column.id) && (
            <LimitCell
              window={windows?.find((window) => window.id === column.id)}
              now={props.now}
            />
          )}
        </TableCell>
      ))}
    </TableRow>
  )
}

/**
 * Each account's colour slot, given out from the oldest account on, so an
 * account keeps its colour whatever its rank, priority or pool order, and
 * through removals unless the one removed had pushed it along.
 */
const accountSlots = (accounts: ReadonlyArray<Account>): ReadonlyMap<string, number> =>
  colorSlots(
    accounts
      .toSorted((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id))
      .map((account) => account.id),
  )

function AccountsCard(props: {
  answer: UsageAnswer<{ readonly rows: ReadonlyArray<BreakdownRow> }>
  range: UsageRange
  list: AccountList
  openId: string | undefined
  openAccount: (account: Account) => void
}) {
  const { list, openId, openAccount } = props
  const lastNames = useLastNames(list)
  const kind = useMemo((): BreakdownKind => {
    const held = (row: BreakdownRow) => list.accounts.find((account) => account.id === row.key)
    const slots = accountSlots(list.accounts)
    return {
      id: "dash-accounts",
      title: "Accounts",
      noun: "Account",
      requests: true,
      label: (row) =>
        held(row)?.label ??
        lastNames.get(row.key)?.label ??
        row.account?.label ??
        "Removed account",
      // One no longer held is grey.
      color: (row) => {
        const slot = slots.get(row.key)
        return slot === undefined ? seriesColor(OTHER) : slotColor(slot)
      },
      renderName: (row) => {
        const account = held(row)
        if (account === undefined) {
          return <RemovedAccountName account={lastNames.get(row.key) ?? row.account} />
        }
        return (
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <ProviderMark provider={account.provider} size={14} />
            <RowLink
              account={account}
              onOpen={(event) => {
                event.stopPropagation()
                openAccount(account)
              }}
            />
          </span>
        )
      },
      rowProps: (row) => {
        const account = held(row)
        if (account === undefined) return {}
        return {
          "data-account-row": "",
          "data-state": openId === account.id ? "selected" : undefined,
          onClick: () => openAccount(account),
        }
      },
    }
  }, [list, lastNames, openId, openAccount])
  return <BreakdownCard kind={kind} answer={props.answer} range={props.range} />
}
