import type { Graph } from "@cosmos.gl/graph"
import { type LabelOptions, LabelRenderer } from "@interacta/css-labels"

import type { GraphData, GraphKind } from "./graph-data"
import {
  labelLimits,
  pointsToLabel,
  selectedPointsToLabel,
  topByDegree,
} from "./graph-labels"
import { LABEL_BACKGROUND, LABEL_TEXT, PAGE_BG } from "./theme"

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
  /** The labeled points of the selection. Null while nothing is selected. */
  let selected: readonly number[] | null = null

  const pointLabels = (): LabelOptions[] => {
    // While the layout runs, a read must not wait for the GPU: the positions
    // are then one step old. The draw after the last step reads the exact ones.
    const options = { nonBlocking: graph.isSimulationRunning }
    const inView = selected
      ? new Map<number, [number, number]>()
      : graph.getSampledPointPositionsMap(options)
    const points =
      selected ?? pointsToLabel(data.degrees, top, inView.keys(), limits.inView)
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
        weight: 1 - rank / points.length,
        style: `background: ${LABEL_BACKGROUND}; color: ${LABEL_TEXT}; filter: none; font-weight: 500; line-height: 1; max-width: 350px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`,
      }
    })
  }

  const kindLabels = (): LabelOptions[] => {
    if (selected) return []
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
        style: `background: none; color: ${LABEL_TEXT}; opacity: 0.9; filter: none; font-weight: 500; line-height: 1; letter-spacing: -0.02em; text-shadow: 0 0 2px ${PAGE_BG}, 0 0 4px ${PAGE_BG}; white-space: nowrap;`,
      }
    })
  }

  const draw = () => {
    renderer.setLabels([...kindLabels(), ...pointLabels()])
    renderer.draw()
  }

  /** Labels only `points` (null: no selection). The label of `focus` always shows. */
  const setHighlight = (points: readonly number[] | null, focus?: number) => {
    selected =
      points &&
      selectedPointsToLabel(data.degrees, points, focus, limits.selected)
    graph.trackPointPositionsByIndices([...(selected ?? top)])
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
