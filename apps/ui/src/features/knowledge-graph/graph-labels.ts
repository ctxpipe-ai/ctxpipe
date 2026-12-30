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
 * The points that get a label, the most important first. With no selection:
 * the top points of the graph, then the top points of `inView`, the sample of
 * the points on the screen. With a selection (`highlighted`): only its points.
 */
export function pointsToLabel(
  degrees: readonly number[],
  top: readonly number[],
  inView: Iterable<number>,
  highlighted: readonly number[] | null,
  limits: ReturnType<typeof labelLimits>,
): number[] {
  if (highlighted) return topByDegree(degrees, highlighted, limits.selected)
  const known = new Set(top)
  const others = [...inView].filter((point) => !known.has(point))
  return [...top, ...topByDegree(degrees, others, limits.inView)]
}
