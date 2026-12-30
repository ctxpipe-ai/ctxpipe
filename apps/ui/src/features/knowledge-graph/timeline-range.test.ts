import { describe, expect, it } from "vitest"

import {
  brushRange,
  firstPlaybackRange,
  nextPlaybackRange,
  rangeWithEdgeAt,
} from "./timeline-range"

const history = { from: 0, to: 100 }

describe("brushRange", () => {
  it("draws a new range in both directions, up to the ends of the history", () => {
    expect(brushRange("new", null, 20, 40, history)).toEqual({
      from: 20,
      to: 40,
    })
    expect(brushRange("new", { from: 1, to: 2 }, 40, -5, history)).toEqual({
      from: 0,
      to: 40,
    })
  })

  it("moves a range and keeps its length at the end of the history", () => {
    const range = { from: 70, to: 90 }
    expect(brushRange("move", range, 80, 75, history)).toEqual({
      from: 65,
      to: 85,
    })
    expect(brushRange("move", range, 80, 99, history)).toEqual({
      from: 80,
      to: 100,
    })
  })

  it("moves one edge, also past the other edge", () => {
    const range = { from: 20, to: 40 }
    expect(brushRange("to", range, 40, 60, history)).toEqual({
      from: 20,
      to: 60,
    })
    expect(brushRange("from", range, 20, 50, history)).toEqual({
      from: 40,
      to: 50,
    })
  })
})

describe("playback", () => {
  it("starts from the first tenth of the history", () => {
    expect(firstPlaybackRange({ from: 100, to: 200 })).toEqual({
      from: 100,
      to: 110,
    })
  })

  it("goes one bar later, ends at the end of the history, then stops", () => {
    expect(nextPlaybackRange({ from: 0, to: 10 }, history, 50)).toEqual({
      from: 2,
      to: 12,
    })
    const last = nextPlaybackRange({ from: 89, to: 99 }, history, 50)
    expect(last).toEqual({ from: 90, to: 100 })
    expect(last && nextPlaybackRange(last, history, 50)).toBeNull()
  })
})

describe("rangeWithEdgeAt", () => {
  const range = { from: 20, to: 40 }

  it("moves one edge to a bar", () => {
    expect(rangeWithEdgeAt("from", 3, range, history, 10)).toEqual({
      from: 30,
      to: 40,
    })
    expect(rangeWithEdgeAt("to", 3, range, history, 10)).toEqual({
      from: 20,
      to: 30,
    })
  })

  it("stops an edge at the other edge", () => {
    expect(rangeWithEdgeAt("from", 9, range, history, 10)).toEqual({
      from: 40,
      to: 40,
    })
    expect(rangeWithEdgeAt("to", 0, range, history, 10)).toEqual({
      from: 20,
      to: 20,
    })
  })

  it("starts from the whole history, and clears a range that is the whole history", () => {
    expect(rangeWithEdgeAt("to", 9, null, history, 10)).toEqual({
      from: 0,
      to: 90,
    })
    expect(
      rangeWithEdgeAt("to", 10, { from: 0, to: 95 }, history, 10),
    ).toBeNull()
  })
})
