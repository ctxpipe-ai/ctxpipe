import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useState,
} from "react"

import { focusVisibleClassName } from "@/lib/focus-styles"
import { twMerge } from "@/lib/utils"

import type { ActivityBuckets } from "./activity-buckets"
import type { TimeRange } from "./graph-highlight"
import {
  type BrushGrip,
  brushRange,
  clamp,
  rangeWithEdgeAt,
} from "./timeline-range"
import { usePointerDrag } from "./use-pointer-drag"

const HEIGHT = 48
const SIDE = 5
const EDGES = ["from", "to"] as const

const formatDay = (time: number) =>
  new Date(time).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  })

/**
 * The history of the knowledge graph under the canvas: how many edges were last
 * observed at each time. The user drags over it to select a time range, drags
 * the range or its edges to change it, and clicks outside it to clear it. The
 * edges also take the focus and move with the arrow keys.
 *
 * This is a plain SVG and not a `Chart` as in `ActivitySparkline`: the brush
 * needs the exact scale of the bars.
 */
export function ObservationTimeline({
  buckets,
  history,
  range,
  onBrush,
}: {
  buckets: ActivityBuckets | null
  /** The time from the first bar to the last. */
  history: TimeRange | null
  range: TimeRange | null
  /** Called when a drag ends, and for each key that moves an edge. `null` when the user cleared the range. */
  onBrush: (range: TimeRange | null) => void
}) {
  const [width, setWidth] = useState(0)
  const [draft, setDraft] = useState<TimeRange | null>(null)
  const dragPointer = usePointerDrag()
  const measure = useCallback((element: SVGSVGElement) => {
    // Measure before the first paint; the observer reports only after it.
    setWidth(element.clientWidth)
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  if (!buckets || !history) {
    return (
      <p className="flex h-12 items-center justify-center text-sm text-muted-foreground">
        Empty or invalid timeline data
      </p>
    )
  }

  const plotWidth = Math.max(1, width - 2 * SIDE)
  const msPerPixel = (history.to - history.from) / plotWidth
  const xOf = (time: number) => SIDE + (time - history.from) / msPerPixel

  const startBrush = (
    event: ReactPointerEvent<SVGElement>,
    grip: BrushGrip,
  ) => {
    const startX = event.clientX
    const svgLeft = (
      event.currentTarget.ownerSVGElement ?? event.currentTarget
    ).getBoundingClientRect().left
    const timeOf = (clientX: number) =>
      history.from + (clientX - svgLeft - SIDE) * msPerPixel
    const start = clamp(timeOf(startX), history.from, history.to)
    let next: TimeRange | null = null
    dragPointer(
      event,
      (move) => {
        // A press that moves less than 3 px is a click.
        if (!next && Math.abs(move.clientX - startX) < 3) return
        next = brushRange(grip, range, start, timeOf(move.clientX), history)
        setDraft(next)
      },
      (completed) => {
        setDraft(null)
        if (!completed) return
        if (next) onBrush(next)
        else if (grip === "new") onBrush(null)
      },
    )
  }

  const barWidth = plotWidth / buckets.counts.length
  const highest = Math.max(...buckets.counts)
  const bars = buckets.counts.map((count, index) => ({
    x: SIDE + (index + 0.04) * barWidth,
    height: Math.max(1, (count / highest) * (HEIGHT - 18)),
  }))
  const tickCount = Math.max(1, Math.floor(plotWidth / 100))
  const shown = draft ?? range

  return (
    <figure
      aria-label="History"
      className="relative h-12 overflow-hidden px-1 font-sans text-xs"
    >
      <svg ref={measure} className="block size-full touch-none select-none">
        {bars.map((bar) => (
          <rect
            key={bar.x}
            x={bar.x}
            y={HEIGHT - 1 - bar.height}
            width={barWidth * 0.92}
            height={bar.height}
            fill="rgba(113, 113, 122, 0.58)"
          />
        ))}
        {Array.from({ length: tickCount }, (_, tick) => {
          const time =
            history.from + ((history.to - history.from) * tick) / tickCount
          return (
            <g key={time}>
              <line
                x1={xOf(time)}
                x2={xOf(time)}
                y1={1}
                y2={13}
                stroke="rgba(161, 161, 170, 0.25)"
              />
              <text x={xOf(time) + 5} y={12} className="fill-muted-foreground">
                {formatDay(time)}
              </text>
            </g>
          )
        })}
        <rect
          data-timeline-brush
          width="100%"
          height="100%"
          fill="transparent"
          className="cursor-crosshair"
          onPointerDown={(event) => startBrush(event, "new")}
        />
        {shown ? (
          <rect
            data-timeline-range
            x={xOf(shown.from)}
            y={1}
            width={xOf(shown.to) - xOf(shown.from)}
            height={HEIGHT - 2}
            fill="rgba(45, 212, 191, 0.55)"
            fillOpacity={0.28}
            className="cursor-grab"
            onPointerDown={(event) => startBrush(event, "move")}
          />
        ) : null}
        {shown
          ? EDGES.map((edge) => (
              <rect
                key={edge}
                x={xOf(shown[edge]) - 3}
                width={6}
                height="100%"
                fill="transparent"
                className="cursor-ew-resize"
                onPointerDown={(event) => startBrush(event, edge)}
              />
            ))
          : null}
      </svg>
      {/* The keyboard moves the edges with these; the pointer uses the SVG.
          They are not a React Aria `Slider`: it can name a value only as a
          number, so a screen reader would read a timestamp and not a date. */}
      {EDGES.map((edge) => {
        const time = (shown ?? history)[edge]
        const barCount = buckets.counts.length
        return (
          <input
            key={edge}
            type="range"
            aria-label={edge === "from" ? "Range start" : "Range end"}
            aria-valuetext={formatDay(time)}
            max={barCount}
            value={Math.round(
              ((time - history.from) / (history.to - history.from)) * barCount,
            )}
            onChange={(event) =>
              onBrush(
                rangeWithEdgeAt(
                  edge,
                  event.target.valueAsNumber,
                  range,
                  history,
                  barCount,
                ),
              )
            }
            style={{ left: xOf(time) }}
            className={twMerge(
              focusVisibleClassName,
              "pointer-events-none absolute inset-y-1 ml-px w-1.5 appearance-none bg-transparent focus-visible:absolute [&::-moz-range-thumb]:opacity-0 [&::-webkit-slider-thumb]:appearance-none",
            )}
          />
        )
      })}
    </figure>
  )
}
