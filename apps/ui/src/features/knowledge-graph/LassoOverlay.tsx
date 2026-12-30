import { type PointerEvent as ReactPointerEvent, useState } from "react"

import { LASSO_LINE } from "./theme"
import { usePointerDrag } from "./use-pointer-drag"

type LassoPath = [number, number][]

/**
 * The layer over the knowledge graph canvas while the lasso tool is on. The
 * user draws a shape around nodes, and the release closes it. The path is in
 * pixels from the top left corner of the canvas.
 */
export function LassoOverlay({
  onDraw,
}: {
  onDraw: (path: LassoPath) => void
}) {
  const [path, setPath] = useState<LassoPath>([])
  const dragPointer = usePointerDrag()

  const startPath = (event: ReactPointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    let drawn: LassoPath = [[event.clientX - box.left, event.clientY - box.top]]
    dragPointer(
      event,
      (move) => {
        drawn = [...drawn, [move.clientX - box.left, move.clientY - box.top]]
        setPath(drawn)
      },
      (completed) => {
        setPath([])
        // Two points make no shape: a click leaves the tool on.
        if (completed && drawn.length > 2) onDraw(drawn)
      },
    )
  }

  return (
    <svg
      aria-hidden
      data-lasso
      className="absolute inset-0 z-5 size-full cursor-crosshair touch-none"
      onPointerDown={startPath}
    >
      <polyline
        points={path.map((point) => point.join(",")).join(" ")}
        fill="none"
        stroke={LASSO_LINE}
        strokeWidth={2}
      />
    </svg>
  )
}
