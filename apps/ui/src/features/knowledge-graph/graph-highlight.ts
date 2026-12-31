import type { GraphData } from "./graph-data"

export type TimeRange = { from: number; to: number }

/**
 * The points and the links that stay bright for a time range: the links that
 * were last observed in it and their end points. With selected points, a point
 * must also be one of them, and a link must be between two of them.
 */
export function graphHighlight(
  { links, linkTimes }: Pick<GraphData, "links" | "linkTimes">,
  selected: readonly number[] | null,
  range: TimeRange,
): { points: number[]; links: number[] } {
  const selection = selected && new Set(selected)
  const brightLinks: number[] = []
  const pointsInRange = new Set<number>()
  linkTimes.forEach((time, link) => {
    if (time === null || time < range.from || time > range.to) return
    const source = links[link * 2] ?? -1
    const target = links[link * 2 + 1] ?? -1
    pointsInRange.add(source).add(target)
    if (selection && !(selection.has(source) && selection.has(target))) return
    brightLinks.push(link)
  })
  const points = [...(selection ?? pointsInRange)].filter((point) =>
    pointsInRange.has(point),
  )
  return { points, links: brightLinks }
}
