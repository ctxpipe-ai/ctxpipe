import type { TimeRange } from "./graph-highlight"

/** The part of the brush that the pointer holds. */
export type BrushGrip = "new" | "move" | "from" | "to"

export const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value))

/** Moves a range by `offset` and keeps its length, up to the ends of the history. */
function shift(
  range: TimeRange,
  offset: number,
  history: TimeRange,
): TimeRange {
  const by = clamp(offset, history.from - range.from, history.to - range.to)
  return { from: range.from + by, to: range.to + by }
}

/**
 * The range while the pointer goes from the time `start` to the time `now`.
 * `range` is the range at the start of the drag. A drag of an edge past the
 * other edge turns the range around.
 */
export function brushRange(
  grip: BrushGrip,
  range: TimeRange | null,
  start: number,
  now: number,
  history: TimeRange,
): TimeRange {
  if (grip === "move" && range) return shift(range, now - start, history)
  const anchor =
    range && grip === "from"
      ? range.to
      : range && grip === "to"
        ? range.from
        : start
  const end = clamp(now, history.from, history.to)
  return { from: Math.min(anchor, end), to: Math.max(anchor, end) }
}

/**
 * The range with one edge at the start of the bar `bar` (`barCount`: the end of
 * the history). With no range, the edges are at the ends of the history. Null
 * when the range is the whole history.
 */
export function rangeWithEdgeAt(
  edge: "from" | "to",
  bar: number,
  range: TimeRange | null,
  history: TimeRange,
  barCount: number,
): TimeRange | null {
  const time = history.from + ((history.to - history.from) * bar) / barCount
  const { from, to } = range ?? history
  const next =
    edge === "from"
      ? { from: Math.min(time, to), to }
      : { from, to: Math.max(time, from) }
  return next.from <= history.from && next.to >= history.to ? null : next
}

/** The first range of the playback when the user set none: the first tenth of the history. */
export function firstPlaybackRange(history: TimeRange): TimeRange {
  return {
    from: history.from,
    to: history.from + (history.to - history.from) / 10,
  }
}

/** The range one bar later, or null when the range is at the end of the history. */
export function nextPlaybackRange(
  range: TimeRange,
  history: TimeRange,
  barCount: number,
): TimeRange | null {
  if (range.to >= history.to) return null
  return shift(range, (history.to - history.from) / barCount, history)
}
