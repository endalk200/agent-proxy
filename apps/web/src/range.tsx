import { CalendarDays } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

import type { RangeKey, UsageRange } from "./daemon-api.ts"
import { dayText, isoDay, parseIsoDay } from "./format.ts"
import { setSearchParams, useSearchParam } from "./route.ts"
import { useNow } from "./useDaemon.ts"

/** The range the usage pages cover, which they share through the address, and the control that picks it. */

const RANGE_KEYS: ReadonlyArray<RangeKey> = ["6h", "24h", "7d", "30d", "90d", "custom", "lifetime"]
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** The range in the address: `?range=…`, with `from` and `to` for a custom one; 7d otherwise. */
export function useRange(): UsageRange {
  const key = useSearchParam("range")
  const from = useSearchParam("from")
  const to = useSearchParam("to")
  if (key === "custom") {
    return from !== null &&
      to !== null &&
      DAY_PATTERN.test(from) &&
      DAY_PATTERN.test(to) &&
      from <= to
      ? { key, from, to }
      : { key: "7d" }
  }
  const known = RANGE_KEYS.find((candidate) => candidate === key)
  return known === undefined || known === "custom" ? { key: "7d" } : { key: known }
}

/** "the last 7 days", "Nov 1 – Nov 12": the range in words. */
export const rangeWords = (range: UsageRange): string => {
  switch (range.key) {
    case "6h":
      return "the last 6 hours"
    case "24h":
      return "the last 24 hours"
    case "7d":
      return "the last 7 days"
    case "30d":
      return "the last 30 days"
    case "90d":
      return "the last 90 days"
    case "lifetime":
      return "all time"
    case "custom":
      return range.from === range.to
        ? dayText(parseIsoDay(range.from))
        : `${dayText(parseIsoDay(range.from))} – ${dayText(parseIsoDay(range.to))}`
  }
}

/**
 * Says there is no `what` in `range`, narrowed to `within` when given: "No
 * requests in the last 7 days, in darash.", or "No requests yet."
 */
export const noneIn = (what: string, range: UsageRange, within?: string): string =>
  range.key === "lifetime"
    ? `No ${[what, within, "yet"].filter((part) => part !== undefined).join(" ")}.`
    : `No ${what} in ${[rangeWords(range), within].filter((part) => part !== undefined).join(", ")}.`

const rangeLabels: Readonly<Record<RangeKey, string>> = {
  "6h": "6h",
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  "90d": "90d",
  custom: "Custom",
  lifetime: "Lifetime",
}

/** Picks a preset range; 7d, the default, leaves the address bare. */
const pickRange = (key: Exclude<RangeKey, "custom">) =>
  setSearchParams({ range: key === "7d" ? undefined : key, from: undefined, to: undefined })

/** The range control: a segmented row of presets, and Custom, which asks for two calendar days. */
export function RangePicker(props: { range: UsageRange }) {
  const { range } = props
  const [open, setOpen] = useState(false)
  const today = isoDay(useNow(60_000))
  const [from, setFrom] = useState(range.key === "custom" ? range.from : today)
  const [to, setTo] = useState(range.key === "custom" ? range.to : today)
  const valid = DAY_PATTERN.test(from) && DAY_PATTERN.test(to) && from <= to
  return (
    <ToggleGroup
      aria-label="Range"
      variant="outline"
      size="sm"
      spacing={0}
      value={[range.key]}
      onValueChange={(next) => {
        const key = RANGE_KEYS.find((candidate) => next.includes(candidate))
        if (key !== undefined && key !== "custom") pickRange(key)
      }}
      className="bg-background"
    >
      {RANGE_KEYS.map((key) =>
        key === "custom" ? (
          <Popover
            key={key}
            open={open}
            onOpenChange={(next) => {
              if (next && range.key === "custom") {
                setFrom(range.from)
                setTo(range.to)
              }
              setOpen(next)
            }}
          >
            <PopoverTrigger render={<ToggleGroupItem value="custom" className="gap-1.5 px-3" />}>
              <CalendarDays />
              {range.key === "custom" ? rangeWords(range) : rangeLabels.custom}
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={8} className="w-80 gap-5 p-5">
              <PopoverHeader>
                <PopoverTitle className="text-base">Custom range</PopoverTitle>
                <PopoverDescription>Whole calendar days, both included.</PopoverDescription>
              </PopoverHeader>
              <form
                className="flex flex-col gap-5"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!valid) return
                  setSearchParams({ range: "custom", from, to })
                  setOpen(false)
                }}
              >
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="range-from">From</Label>
                    <Input
                      id="range-from"
                      type="date"
                      value={from}
                      max={to}
                      onChange={(event) => setFrom(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="range-to">To</Label>
                    <Input
                      id="range-to"
                      type="date"
                      value={to}
                      min={from}
                      max={today}
                      onChange={(event) => setTo(event.target.value)}
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={!valid}>
                    Apply
                  </Button>
                </div>
              </form>
            </PopoverContent>
          </Popover>
        ) : (
          <ToggleGroupItem key={key} value={key} className="px-3">
            {rangeLabels[key]}
          </ToggleGroupItem>
        ),
      )}
    </ToggleGroup>
  )
}
