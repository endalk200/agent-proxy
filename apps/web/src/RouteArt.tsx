import { useState } from "react"

import { useUsage } from "./usage.tsx"

/**
 * The art behind a page's head: many sessions drawn as strands that run into
 * one endpoint and leave it for a few accounts. It is decoration, faint
 * enough to read text over. As the page scrolls, the strands gather into the
 * top bar's rule and rest there (see `.route-art` in styles.css); where
 * scroll-driven animation is missing or motion is reduced, the art scrolls
 * away with the page. A glint runs through it when a request finishes.
 */

const WIDTH = 1200
const HEIGHT = 300
/**
 * Where the strands meet: clear of the title on its left (`.route-art-canvas`
 * in styles.css keeps it so where the page is narrow) and the actions under it.
 */
const HUB = { x: 850, y: 46 }
const SESSIONS = 25
const ACCOUNTS = 5

/** Strand `i` of the sessions: spread out on the left, closing on the hub. */
const sessionPath = (i: number) => {
  const y = -130 + (i / (SESSIONS - 1)) * 420
  const end = HUB.y + (i - (SESSIONS - 1) / 2) * 0.5
  return `M0 ${y}C420 ${y} 560 ${end} ${HUB.x} ${end}`
}

/** Strand `i` to the accounts: from the hub, fanning out to the right edge. */
const accountPath = (i: number) => {
  const y = -14 + (i / (ACCOUNTS - 1)) * 250
  return `M${HUB.x} ${HUB.y}C${HUB.x + 130} ${HUB.y} ${HUB.x + 150} ${y} ${WIDTH} ${y}`
}

const sessions = Array.from({ length: SESSIONS }, (_, i) => sessionPath(i))
const accounts = Array.from({ length: ACCOUNTS }, (_, i) => accountPath(i))

export function RouteArt() {
  return (
    // Invisible on phones, not undisplayed, so a glint that starts there still ends.
    <div className="route-art max-md:invisible" aria-hidden="true">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        width={WIDTH}
        height={HEIGHT}
        fill="none"
        className="route-art-canvas"
      >
        <g className="route-art-strands" stroke="var(--primary)">
          <g opacity={0.2}>
            {[...sessions, ...accounts].map((d) => (
              <path key={d} d={d} vectorEffect="non-scaling-stroke" />
            ))}
          </g>
          <Glint />
        </g>
        <path
          className="route-art-hub"
          d={`M${HUB.x} ${HUB.y - 9}l9 9-9 9-9-9z`}
          fill="var(--warning)"
        />
      </svg>
    </div>
  )
}

/** The latest request, running in along one strand and out along another. */
function Glint() {
  const { lastRecorded } = useUsage()
  // One at a time: requests that finish while it runs don't restart it.
  const [running, setRunning] = useState<number | undefined>()
  const [seen, setSeen] = useState(lastRecorded?.at)
  if (lastRecorded !== undefined && lastRecorded.at !== seen) {
    setSeen(lastRecorded.at)
    if (running === undefined) setRunning(lastRecorded.at)
  }
  if (running === undefined) return null
  return (
    <g
      key={running}
      stroke="var(--foreground)"
      opacity={0.75}
      onAnimationEnd={() => setRunning(undefined)}
    >
      <path
        className="route-art-glint"
        d={`${sessions[running % SESSIONS]}${accounts[running % ACCOUNTS]?.replace(/^M[^C]+/, "")}`}
        pathLength={1}
      />
    </g>
  )
}
