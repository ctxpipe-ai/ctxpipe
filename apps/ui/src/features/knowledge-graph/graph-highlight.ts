import type { GraphData } from "./graph-data"

export type TimeRange = { from: number; to: number }

/** The points and the links that stay bright. The canvas dims all others. */
export type GraphHighlight = { points: number[]; links: number[] }

/**
 * What stays bright for the selected points and the time range. A selection
 * keeps its points and the links between them. A range keeps the links that
 * were last observed in it and their end points. With both, a point or a link
 * must pass both. With neither, the result is null and nothing dims.
 */
export function graphHighlight(
  { links, linkTimes }: Pick<GraphData, "links" | "linkTimes">,
  selected: readonly number[] | null,
  range: TimeRange | null,
): GraphHighlight | null {
  if (!selected && !range) return null
  const selection = selected && new Set(selected)
  const brightLinks: number[] = []
  const pointsInRange = new Set<number>()
  linkTimes.forEach((time, link) => {
    if (range && (time === null || time < range.from || time > range.to)) return
    const source = links[link * 2] ?? -1
    const target = links[link * 2 + 1] ?? -1
    pointsInRange.add(source).add(target)
    if (selection && !(selection.has(source) && selection.has(target))) return
    brightLinks.push(link)
  })
  const points = selection
    ? [...selection].filter((point) => !range || pointsInRange.has(point))
    : [...pointsInRange]
  return { points, links: brightLinks }
}
