import type { ReactNode } from "react"

import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

/**
 * A dashboard card: a region under a rule, named by its title, with a line
 * under the title and the card's tools on the right.
 */
export function DashCard(props: {
  id: string
  title: string
  sub: string
  action?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <section aria-labelledby={props.id} className={cn("min-w-0", props.className)}>
      <Card className="h-full">
        <CardHeader className="max-sm:grid-cols-1!">
          <CardTitle>
            <h2 id={props.id} className="text-xl font-semibold tracking-[-0.015em]">
              {props.title}
            </h2>
          </CardTitle>
          <CardDescription>{props.sub}</CardDescription>
          {props.action !== undefined && (
            // Below sm the actions drop under the title, so it keeps its width.
            <CardAction className="max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-3 max-sm:justify-self-start">
              {props.action}
            </CardAction>
          )}
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-5">{props.children}</CardContent>
      </Card>
    </section>
  )
}

/** A card's body until its answer comes: a skeleton, or why it can't. */
export function Pending(props: { error: string | undefined; short?: boolean }) {
  return props.error === undefined ? (
    <Skeleton className={props.short === true ? "h-40" : "h-72"} />
  ) : (
    <Empty>Usage isn't available. {props.error}</Empty>
  )
}

/** A card with nothing to show, saying why. */
export function Empty(props: { children: ReactNode; tall?: boolean }) {
  return (
    <p
      className={cn(
        "flex items-center justify-center rounded-lg border border-dashed border-border px-6 text-center text-sm text-muted-foreground",
        props.tall === true ? "min-h-72" : "min-h-32",
      )}
    >
      {props.children}
    </p>
  )
}
