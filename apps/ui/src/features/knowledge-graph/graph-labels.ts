/** The label limits of the canvas. A large graph shows fewer labels. */
export function labelLimits(isLarge: boolean) {
  return isLarge
    ? { top: 24, inView: 20, selected: 100 }
    : { top: 40, inView: 40, selected: 100 }
}

/** The points with the most connections, the highest degree first. */
export function topByDegree(
  degrees: readonly number[],
  points: Iterable<number>,
  limit: number,
): number[] {
  return [...points]
    .sort((a, b) => (degrees[b] ?? 0) - (degrees[a] ?? 0) || a - b)
    .slice(0, limit)
}

/**
 * The points that get a label while nothing is selected, the most important
 * first: the top points of the graph, then the top points of `inView`, the
 * sample of the points on the screen.
 */
export function pointsToLabel(
  degrees: readonly number[],
  top: readonly number[],
  inView: Iterable<number>,
  limit: number,
): number[] {
  const known = new Set(top)
  const others = [...inView].filter((point) => !known.has(point))
  return [...top, ...topByDegree(degrees, others, limit)]
}

/**
 * The points of a selection that get a label, the most important first. The
 * point with the focus ring (`focus`) is first, however few links it has.
 */
export function selectedPointsToLabel(
  degrees: readonly number[],
  selected: readonly number[],
  focus: number | undefined,
  limit: number,
): number[] {
  if (focus === undefined || !selected.includes(focus)) {
    return topByDegree(degrees, selected, limit)
  }
  const others = selected.filter((point) => point !== focus)
  return [focus, ...topByDegree(degrees, others, limit - 1)]
}
