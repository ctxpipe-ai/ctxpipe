import { KIND_PALETTE } from "./theme"

type PointRow = { id: string; label: string; kind: string; degree: number }

type LinkRow = {
  source: string
  target: string
  confidence: number | null
  lastObservedAtMs: number | null
}

/** One kind of point, with its color and the indices of its points. */
export type GraphKind = { kind: string; color: string; points: number[] }

/** The scale from a value of a row to a size on the canvas. */
export type SizeScale = {
  /** The value that gets the smallest size. A lower value gets it too. */
  low: number
  /** The value that gets the largest size. A higher value gets it too. */
  high: number
  sizes: readonly [number, number]
}

/** The rows of the knowledge graph as the arrays that the engine reads. */
export type GraphData = {
  pointIds: string[]
  indexById: Map<string, number>
  labels: string[]
  degrees: number[]
  /** The most frequent kind is first. */
  kinds: GraphKind[]
  isLarge: boolean
  pointColors: Float32Array
  pointSizes: Float32Array
  /** The index in `kinds` for each point. */
  pointClusters: number[]
  /** Two point indices for each link: the source, then the target. */
  links: Float32Array
  /** NaN for a link with no confidence: the engine draws its default width. */
  linkWidths: Float32Array
  linkTimes: (number | null)[]
  degreeScale: SizeScale | null
  confidenceScale: SizeScale | null
}

function quantile(sorted: readonly number[], share: number): number {
  const position = (sorted.length - 1) * share
  const below = Math.floor(position)
  const low = sorted[below] ?? 0
  const high = sorted[below + 1] ?? low
  return low + (high - low) * (position - below)
}

/**
 * The scale of a set of values. It goes from the 5th to the 95th percentile, so
 * that one very high value does not make all the others look the same.
 */
export function sizeScale(
  values: readonly number[],
  sizes: readonly [number, number],
): SizeScale | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return { low: quantile(sorted, 0.05), high: quantile(sorted, 0.95), sizes }
}

/** The size of a value: logarithmic, and correct for a value of 0. */
export function sizeOf(value: number, scale: SizeScale): number {
  const [smallest, largest] = scale.sizes
  if (scale.high <= scale.low) return smallest
  const low = Math.log1p(scale.low)
  const share = (Math.log1p(value) - low) / (Math.log1p(scale.high) - low)
  return smallest + (largest - smallest) * Math.min(1, Math.max(0, share))
}

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

/** Turns the rows into the arrays of the engine. The index of a row is the index of its point. */
export function buildGraphData(
  points: readonly PointRow[],
  linkRows: readonly LinkRow[],
): GraphData {
  const isLarge = points.length > 20_000
  const indexById = new Map(points.map((point, index) => [point.id, index]))

  const pointsByKind = new Map<string, number[]>()
  points.forEach((point, index) => {
    const indices = pointsByKind.get(point.kind)
    if (indices) indices.push(index)
    else pointsByKind.set(point.kind, [index])
  })
  const kinds = [...pointsByKind]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([kind, indices], rank) => ({
      kind,
      color: KIND_PALETTE[rank % KIND_PALETTE.length] ?? KIND_PALETTE[0],
      points: indices,
    }))

  const degrees = points.map((point) => point.degree)
  const degreeScale = sizeScale(degrees, isLarge ? [1, 22] : [4, 12])
  const pointSizes = Float32Array.from(degrees, (degree) =>
    degreeScale ? sizeOf(degree, degreeScale) : Number.NaN,
  )
  const pointColors = new Float32Array(points.length * 4)
  const pointClusters = new Array<number>(points.length)
  kinds.forEach((kind, cluster) => {
    const color = hexToRgb(kind.color)
    for (const index of kind.points) {
      pointColors.set([...color, 1], index * 4)
      pointClusters[index] = cluster
    }
  })

  const ends: number[] = []
  const linkTimes: (number | null)[] = []
  const confidences: (number | null)[] = []
  for (const link of linkRows) {
    const source = indexById.get(link.source)
    const target = indexById.get(link.target)
    if (source === undefined || target === undefined) continue
    ends.push(source, target)
    linkTimes.push(link.lastObservedAtMs)
    confidences.push(link.confidence)
  }
  const confidenceScale = sizeScale(
    confidences.filter((confidence) => confidence !== null),
    isLarge ? [0.25, 2.8] : [0.5, 3.2],
  )

  return {
    pointIds: points.map((point) => point.id),
    indexById,
    labels: points.map((point) => point.label),
    degrees,
    kinds,
    isLarge,
    pointColors,
    pointSizes,
    pointClusters,
    links: Float32Array.from(ends),
    linkWidths: Float32Array.from(confidences, (confidence) =>
      confidence === null || !confidenceScale
        ? Number.NaN
        : sizeOf(confidence, confidenceScale),
    ),
    linkTimes,
    degreeScale,
    confidenceScale,
  }
}

/**
 * The positions before the first step of the layout. A point that the last
 * graph had keeps its place. The others start on a spiral around `center`, so
 * that the same rows always give the same layout.
 */
export function startPositions(
  pointIds: readonly string[],
  center: number,
  previous: ReadonlyMap<string, readonly [number, number]>,
): Float32Array {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  const positions = new Float32Array(pointIds.length * 2)
  pointIds.forEach((id, index) => {
    const radius = 10 * Math.sqrt(index + 0.5)
    const spiral = [
      center + radius * Math.cos(index * goldenAngle),
      center + radius * Math.sin(index * goldenAngle),
    ]
    positions.set(previous.get(id) ?? spiral, index * 2)
  })
  return positions
}
