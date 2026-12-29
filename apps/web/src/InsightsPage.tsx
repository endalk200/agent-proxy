import { X } from "lucide-react"
import { useMemo, useState } from "react"

import { PageContent, PageHeader } from "@/components/page"
import { Button } from "@/components/ui/button"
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
} from "./breakdown.tsx"
import { OTHER, seriesColor, slotColor } from "./charts.tsx"
import {
  type BreakdownRow,
  type SkillLoads,
  UNKNOWN,
  type UsageBreakdown,
  type UsageRange,
} from "./daemon-api.ts"
import { DashCard, Empty, Pending } from "./DashCard.tsx"
import { count, dayText } from "./format.ts"
import { providerNames } from "./model.ts"
import { noneIn, RangePicker, rangeWords, useRange } from "./range.tsx"
import { setSearchParams, useSearchParam } from "./route.ts"
import { ProviderMark, Tip } from "./ui.tsx"
import { rangeKey, type UsageAnswer, useUsage, useUsageQuery } from "./usage.tsx"

/**
 * What the usage was for, at `/insights`: by project, by effort and by main
 * agent or subagent, and how often each skill was loaded, over the range the
 * Dashboard shares. Choosing a project narrows every other card to it and
 * adds its models; the projects themselves stay, to move from one to another.
 */
export function InsightsPage(props: {
  /** False until the daemon first answers. */
  loaded: boolean
  reachable: boolean
}) {
  const range = useRange()
  return (
    <>
      <PageHeader
        title="Insights"
        description="What your usage was for: which projects, at what effort, by which agents, and with which skills."
        actions={
          <div className="-m-1 max-w-full overflow-x-auto p-1">
            <RangePicker range={range} />
          </div>
        }
      />
      {props.loaded && (
        <PageContent stale={!props.reachable}>
          <Cards range={range} />
        </PageContent>
      )}
    </>
  )
}

/** Keeps the chosen project in the address, or takes it out. */
const chooseProject = (id: string | undefined) => setSearchParams({ project: id })

function Cards(props: { range: UsageRange }) {
  const { range } = props
  const project = useSearchParam("project") || undefined
  const { throttle } = useUsage()
  const scope = `${rangeKey(range)}:${project ?? ""}`
  const projects = useUsageQuery(
    `projects:${rangeKey(range)}`,
    (client, tz) => client.usageBreakdown({ range, tz }, "project"),
    throttle.charts,
  )
  const efforts = useUsageQuery(
    `efforts:${scope}`,
    (client, tz) => client.usageBreakdown({ range, tz, projectId: project }, "effort"),
    throttle.charts,
  )
  const agents = useUsageQuery(
    `agents:${scope}`,
    (client, tz) => client.usageBreakdown({ range, tz, projectId: project }, "agent"),
    throttle.charts,
  )
  const skills = useUsageQuery(
    `skills:${scope}`,
    (client, tz) => client.skillLoads({ range, tz, projectId: project }),
    throttle.charts,
  )
  const loading = projects.stale || efforts.stale || agents.stale || skills.stale
  const rows = projects.data?.rows
  const labels = useMemo(() => projectLabels(rows ?? []), [rows])
  const name = project === undefined ? undefined : labelOf(labels, project)
  const within = name === undefined ? undefined : `in ${name}`
  return (
    <div
      className={cn("flex flex-col gap-6 transition-opacity", loading && "opacity-75")}
      aria-busy={loading}
    >
      {name !== undefined && (
        <p className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>
            Showing only <b className="font-medium text-foreground">{name}</b>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => chooseProject(undefined)}
          >
            <X aria-hidden="true" />
            Show every project
          </Button>
        </p>
      )}
      <div className="grid gap-x-12 gap-y-6 xl:grid-cols-2">
        <ProjectsCard answer={projects} range={range} chosen={project} labels={labels} />
        {project !== undefined && <ProjectModels range={range} project={project} within={within} />}
        <BreakdownCard kind={EFFORTS} answer={efforts} range={range} within={within} />
        <BreakdownCard kind={AGENTS} answer={agents} range={range} within={within} />
        <SkillsCard
          answer={skills}
          range={range}
          within={within}
          // A chosen project's models make five cards, which leave the last a row of its own.
          className={project === undefined ? undefined : "xl:col-span-2"}
        />
      </div>
    </div>
  )
}

function ProjectModels(props: { range: UsageRange; project: string; within: string | undefined }) {
  const { range, project, within } = props
  const { throttle } = useUsage()
  const models = useUsageQuery(
    `models:${rangeKey(range)}:${project}`,
    (client, tz) => client.usageBreakdown({ range, tz, projectId: project }, "model"),
    throttle.charts,
  )
  return <ModelsCard answer={models} range={range} within={within} />
}

// ----------------------------------------------------------------- unknown

const isUnknown = (row: BreakdownRow) => row.key === UNKNOWN

/** What the page calls usage recorded without the thing a card splits by. */
const UNKNOWN_LABEL = "Unknown"

function UnknownName(props: { why: string }) {
  return (
    <Tip label={props.why}>
      <span
        className="cursor-help text-muted-foreground underline decoration-dotted underline-offset-4"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus says why
        tabIndex={0}
      >
        {UNKNOWN_LABEL}
      </span>
    </Tip>
  )
}

// ---------------------------------------------------------------- projects

/** The last `parts` parts of a project's id: `repo`, or `owner/repo`. */
const tailOf = (id: string, parts: number) => id.split("/").filter(Boolean).slice(-parts).join("/")

const shortName = (row: BreakdownRow) => row.project?.name ?? row.key
const longName = (row: BreakdownRow) => tailOf(row.key, 2)

/** Each project's name, with more of its id where two share a name. */
const projectLabels = (rows: ReadonlyArray<BreakdownRow>): ReadonlyMap<string, string> => {
  const known = rows.filter((row) => row.project !== null)
  const shared = (name: (row: BreakdownRow) => string, row: BreakdownRow) =>
    known.some((other) => other !== row && name(other) === name(row))
  return new Map(
    known.map((row) => [
      row.key,
      !shared(shortName, row) ? shortName(row) : !shared(longName, row) ? longName(row) : row.key,
    ]),
  )
}

/** The name of project `id`, which may have no usage in the range and so no row to name it. */
const labelOf = (labels: ReadonlyMap<string, string>, id: string) =>
  id === UNKNOWN ? UNKNOWN_LABEL : (labels.get(id) ?? (tailOf(id, 1) || id))

function ProjectsCard(props: {
  answer: UsageAnswer<UsageBreakdown>
  range: UsageRange
  chosen: string | undefined
  labels: ReadonlyMap<string, string>
}) {
  const { chosen, labels } = props
  const kind = useMemo((): BreakdownKind => {
    // In the order listed, the most used first, so the slices on screen never share a colour.
    const slots = colorSlots([...labels.keys()])
    const label = (row: BreakdownRow) => labelOf(labels, row.key)
    const toggle = (row: BreakdownRow) => chooseProject(row.key === chosen ? undefined : row.key)
    return {
      id: "insights-projects",
      title: "Projects",
      noun: "Project",
      requests: true,
      isLast: isUnknown,
      label,
      color: (row) => {
        const slot = slots.get(row.key)
        return slot === undefined ? seriesColor(OTHER) : slotColor(slot)
      },
      renderName: (row) => (
        <Tip
          label={
            isUnknown(row)
              ? "Recorded before projects were, or by a client that didn't name its folder."
              : row.key
          }
        >
          <button
            type="button"
            aria-pressed={row.key === chosen}
            className={cn(
              "min-w-0 cursor-pointer truncate rounded-sm text-left font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50",
              isUnknown(row) && "font-normal text-muted-foreground",
            )}
            onClick={(event) => {
              event.stopPropagation()
              toggle(row)
            }}
          >
            {label(row)}
          </button>
        </Tip>
      ),
      rowProps: (row) => ({
        "data-state": row.key === chosen ? "selected" : undefined,
        onClick: () => toggle(row),
      }),
    }
  }, [chosen, labels])
  return <BreakdownCard kind={kind} answer={props.answer} range={props.range} />
}

// ------------------------------------------------------- effort and agents

/**
 * How each effort both providers have named mixes into its provider's hue:
 * from near the background for the least to near white for the most.
 */
const EFFORT_SHADES: Readonly<Record<string, string>> = {
  none: "var(--background) 80%",
  minimal: "var(--background) 72%",
  low: "var(--background) 62%",
  medium: "var(--background) 38%",
  high: "var(--background) 0%",
  xhigh: "white 35%",
  max: "white 60%",
  ultra: "white 78%",
}

/** Its provider's hue, the lighter the harder the model was asked to think. */
const effortColor = ({ effort }: BreakdownRow) => {
  if (effort === null) return seriesColor(OTHER)
  const hue = effort.provider === "claude" ? slotColor(0) : slotColor(1)
  const shade = EFFORT_SHADES[effort.effort]
  return shade === undefined ? hue : `color-mix(in oklab, ${hue}, ${shade})`
}

const EFFORTS: BreakdownKind = {
  id: "insights-effort",
  title: "Effort",
  noun: "Effort",
  requests: true,
  isLast: isUnknown,
  label: ({ effort }) =>
    effort === null ? UNKNOWN_LABEL : `${providerNames[effort.provider]} ${effort.effort}`,
  color: effortColor,
  renderName: ({ effort }) =>
    effort === null ? (
      <UnknownName why="Recorded before effort was, or by a request that left it to the provider." />
    ) : (
      <span className="inline-flex min-w-0 items-center gap-2.5">
        <ProviderMark provider={effort.provider} size={14} />
        <span className="sr-only">{providerNames[effort.provider]}</span>
        <span className="truncate">{effort.effort}</span>
      </span>
    ),
}

const agentNames: Readonly<Record<string, string>> = { main: "Main agent", subagent: "Subagents" }

const AGENTS: BreakdownKind = {
  id: "insights-agents",
  title: "Agents",
  noun: "Agent",
  requests: true,
  isLast: isUnknown,
  label: (row) => agentNames[row.key] ?? UNKNOWN_LABEL,
  color: (row) =>
    row.key === "main" ? slotColor(1) : row.key === "subagent" ? slotColor(4) : seriesColor(OTHER),
  renderName: (row) =>
    isUnknown(row) ? (
      <UnknownName why="Recorded before agents were, or by a client that didn't say." />
    ) : (
      <span className="truncate">{agentNames[row.key]}</span>
    ),
}

// ------------------------------------------------------------------ skills

/** How many skills show before the rest are asked for. */
const TOP_SKILLS = 6

function SkillsCard(props: {
  answer: UsageAnswer<SkillLoads>
  range: UsageRange
  within: string | undefined
  className: string | undefined
}) {
  const [all, setAll] = useState(false)
  const loads = props.answer.data
  const words = [rangeWords(props.range), props.within].filter((part) => part !== undefined)
  const shown = all ? loads?.rows : loads?.rows.slice(0, TOP_SKILLS)
  const more = (loads?.rows.length ?? 0) - TOP_SKILLS
  const most = loads?.rows[0]?.loads ?? 0
  return (
    <DashCard
      id="insights-skills"
      title="Skill loads"
      sub={`Times each skill's instructions were loaded, ${words.join(", ")}`}
      className={cn(props.className)}
    >
      {loads === undefined || shown === undefined ? (
        <Pending error={props.answer.error} short />
      ) : (
        <>
          {shown.length === 0 ? (
            <Empty>{noneIn("skill loads", props.range, props.within)}</Empty>
          ) : (
            <Table aria-labelledby="insights-skills">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col" className={HEAD}>
                    Skill
                  </TableHead>
                  <TableHead scope="col" className={cn(HEAD, NUM)}>
                    Loads
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((row) => (
                  <TableRow key={row.skill} className="hover:bg-transparent">
                    <TableHead scope="row" className={cn(CELL, "w-full max-w-0")}>
                      <span className="flex flex-col gap-1.5 py-2">
                        <span className="truncate font-normal" title={row.skill}>
                          {row.skill}
                        </span>
                        <span
                          aria-hidden="true"
                          className="h-1 rounded-[1px]"
                          style={{
                            width: `${(100 * row.loads) / most}%`,
                            background: slotColor(1),
                          }}
                        />
                      </span>
                    </TableHead>
                    <TableCell className={cn(CELL, NUM)}>{count(row.loads)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {more > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => setAll(!all)}
            >
              {all ? `Show the top ${TOP_SKILLS}` : `Show ${more} more`}
            </Button>
          )}
          <p className="text-xs text-pretty text-muted-foreground">
            Counted since {dayText(loads.countedSince)}. Codex counts may be low: it doesn't say
            when its model picks a skill, so only the reads the proxy recognizes count.
          </p>
        </>
      )}
    </DashCard>
  )
}
