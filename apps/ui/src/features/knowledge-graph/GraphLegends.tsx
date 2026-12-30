import type { ReactNode } from "react"
import { Button } from "react-aria-components"

import { focusRing } from "@/lib/react-aria-utils"

import type { GraphData, GraphKind, SizeScale } from "./graph-data"

/**
 * The legends of the knowledge graph canvas: the color of each node kind, the
 * width of an edge, and the size of a node. A press on a kind selects its nodes.
 */
export function GraphLegends({
  data,
  onKindPress,
}: {
  data: GraphData
  onKindPress: (kind: GraphKind) => void
}) {
  const shownKinds = data.kinds.slice(0, 5)
  const hiddenKinds = data.kinds.length - shownKinds.length
  return (
    <div className="pointer-events-none flex items-end justify-between gap-6 font-sans text-xs text-muted-foreground">
      {/* Secondary chrome: muted until the pointer is on it. */}
      <div className="pointer-events-auto max-h-36 w-48 max-w-[calc(50%-0.75rem)] overflow-hidden px-px opacity-80 transition-opacity hover:opacity-100">
        <p className="leading-5">node colors</p>
        {shownKinds.map((kind) => (
          <Button
            key={kind.kind}
            onPress={() => onKindPress(kind)}
            className={(state) =>
              focusRing({
                ...state,
                className:
                  "flex max-w-full items-center gap-1 rounded-md leading-4.5",
              })
            }
          >
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: kind.color }}
            />
            <span className="truncate">{kind.kind}</span>
          </Button>
        ))}
        {hiddenKinds > 0 ? (
          <p className="leading-4.5">{hiddenKinds} more...</p>
        ) : null}
      </div>
      <div className="pointer-events-auto flex max-w-[calc(50%-0.75rem)] items-end gap-6 opacity-80 transition-opacity hover:opacity-100 @max-[32rem]:hidden">
        <SizeLegend
          title="average by confidence"
          scale={data.confidenceScale}
          lowLabel="low"
          highLabel="high"
          renderMark={(size) => (
            <span
              className="w-7.5 bg-zinc-300"
              style={{ height: Math.max(1, size) }}
            />
          )}
        />
        <SizeLegend
          title="connections count"
          scale={data.degreeScale}
          lowLabel="and less"
          highLabel="and more"
          fractionDigits={0}
          renderMark={(size) => (
            <span
              className="rounded-full bg-zinc-300"
              style={{ width: size, height: size }}
            />
          )}
        />
      </div>
    </div>
  )
}

function SizeLegend({
  title,
  scale,
  lowLabel,
  highLabel,
  fractionDigits = 2,
  renderMark,
}: {
  title: string
  scale: SizeScale | null
  lowLabel: string
  highLabel: string
  fractionDigits?: number
  renderMark: (size: number) => ReactNode
}) {
  if (!scale) return <p>No legend data</p>
  const low = { value: scale.low, size: scale.sizes[0], label: lowLabel }
  const high = { value: scale.high, size: scale.sizes[1], label: highLabel }
  return (
    <div className="flex flex-col items-center gap-0.5">
      <div className="flex items-end gap-3">
        {(scale.high > scale.low ? [low, high] : [low]).map((step) => (
          <div key={step.label} className="flex flex-col items-center">
            {renderMark(step.size)}
            <span className="mt-1 tabular-nums leading-4">
              {step.value.toLocaleString(undefined, {
                maximumFractionDigits: fractionDigits,
              })}
            </span>
            <span className="leading-3.5">{step.label}</span>
          </div>
        ))}
      </div>
      <p>{title}</p>
    </div>
  )
}
