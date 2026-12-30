import type { Graph } from "@cosmos.gl/graph"
import { type LabelOptions, LabelRenderer } from "@interacta/css-labels"

import type { GraphData, GraphKind } from "./graph-data"
import { labelLimits, pointsToLabel, topByDegree } from "./graph-labels"

/**
 * The text labels over the knowledge graph canvas. `draw` reads the current
 * positions from the engine, so call it after each step of the layout, each
 * camera move and each change of the selection.
 */
export function createGraphLabelLayer({
  host,
  graph,
  data,
  onPointClick,
  onKindClick,
}: {
  host: HTMLElement
  graph: Graph
  data: GraphData
  onPointClick: (index: number) => void
  onKindClick: (kind: GraphKind) => void
}) {
  const limits = labelLimits(data.isLarge)
  const top = topByDegree(data.degrees, data.degrees.keys(), limits.top)
  const container = document.createElement("div")
  host.append(container)
  const renderer = new LabelRenderer(container, {
    pointerEvents: "auto",
    padding: { left: 6.5, top: 4.5, right: 6.5, bottom: 4.5 },
    // The wheel zooms the graph also when the pointer is on a label.
    dispatchWheelEventElement: host.querySelector("canvas") ?? undefined,
    onLabelClick: (_event, label) => {
      const [type, index] = label.id.split(":")
      const kind = type === "kind" ? data.kinds[Number(index)] : undefined
      if (kind) onKindClick(kind)
      else onPointClick(Number(index))
    },
  })
  let highlighted: readonly number[] | null = null
  let focused: number | undefined

  const pointLabels = (): LabelOptions[] => {
    // While the layout runs, a read must not wait for the GPU: the positions
    // are then one step old. The draw after the last step reads the exact ones.
    const options = { nonBlocking: graph.isSimulationRunning }
    const inView = highlighted
      ? new Map()
      : graph.getSampledPointPositionsMap(options)
    const points = pointsToLabel(
      data.degrees,
      top,
      inView.keys(),
      highlighted,
      limits,
    )
    const tracked = graph.getTrackedPointPositionsMap(options)
    return points.flatMap((index, rank) => {
      const position = tracked.get(index) ?? inView.get(index)
      if (!position) return []
      const [x, y] = graph.spaceToScreenPosition(position)
      const radius = graph.spaceToScreenRadius(
        graph.getPointRadiusByIndex(index) ?? 0,
      )
      return {
        id: `point:${index}`,
        text: data.labels[index] ?? "",
        x,
        y: y - radius - 5,
        fontSize: 13,
        // When two labels overlap, the one with the higher weight shows.
        weight: index === focused ? 3 : 1 - rank / points.length,
        style:
          "background: #31343f; color: #fafafa; filter: none; font-weight: 500; line-height: 1; max-width: 350px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;",
      }
    })
  }

  const kindLabels = (): LabelOptions[] => {
    if (highlighted) return []
    const centers = graph.getClusterPositions({
      nonBlocking: graph.isSimulationRunning,
    })
    return data.kinds.flatMap(({ kind }, cluster) => {
      const x = centers[cluster * 2]
      const y = centers[cluster * 2 + 1]
      if (x === undefined || y === undefined) return []
      const [screenX, screenY] = graph.spaceToScreenPosition([x, y])
      return {
        id: `kind:${cluster}`,
        text: kind,
        x: screenX,
        // The position of a label is its lower edge: half its height lower puts
        // its middle on the center of the cluster.
        y: screenY + 10.5,
        fontSize: 12,
        weight: 2,
        style:
          "background: none; color: #fafafa; filter: none; font-weight: 500; line-height: 1; letter-spacing: -0.02em; text-shadow: 0 0 2px #09090b, 0 0 4px #09090b; white-space: nowrap;",
      }
    })
  }

  const draw = () => {
    renderer.setLabels([...kindLabels(), ...pointLabels()])
    renderer.draw()
  }

  /** Labels only `points` (null: no selection). The label of `focus` always shows. */
  const setHighlight = (points: readonly number[] | null, focus?: number) => {
    highlighted = points
    focused = focus
    graph.trackPointPositionsByIndices(
      points ? topByDegree(data.degrees, points, limits.selected) : top,
    )
  }
  setHighlight(null)

  return {
    draw,
    setHighlight,
    destroy: () => {
      renderer.destroy()
      container.remove()
    },
  }
}
