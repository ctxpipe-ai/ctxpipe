import { describe, expect, it } from "vitest"

import {
  labelLimits,
  pointsToLabel,
  selectedPointsToLabel,
  topByDegree,
} from "./graph-labels"

const degrees = [1, 9, 5, 5, 7]

describe("topByDegree", () => {
  it("sorts by degree, then by index, and stops at the limit", () => {
    expect(topByDegree(degrees, degrees.keys(), 4)).toEqual([1, 4, 2, 3])
  })
})

describe("pointsToLabel", () => {
  it("adds the points in view after the top points, each one time", () => {
    const top = topByDegree(degrees, degrees.keys(), 2)
    expect(pointsToLabel(degrees, top, [0, 1, 3], 1)).toEqual([1, 4, 3])
  })
})

describe("selectedPointsToLabel", () => {
  it("labels only the selected points, up to the limit", () => {
    expect(selectedPointsToLabel(degrees, [0, 2], undefined, 3)).toEqual([2, 0])
    expect(selectedPointsToLabel(degrees, [], undefined, 3)).toEqual([])
    expect(
      selectedPointsToLabel(degrees, [0, 1, 2, 3, 4], undefined, 3),
    ).toEqual([1, 4, 2])
  })

  it("labels the point with the focus, also when more neighbors than the limit rank above it", () => {
    expect(selectedPointsToLabel(degrees, [0, 1, 2, 3, 4], 0, 3)).toEqual([
      0, 1, 4,
    ])
  })

  it("does not label the point with the focus when the time range dims it", () => {
    expect(selectedPointsToLabel(degrees, [1, 2], 0, 3)).toEqual([1, 2])
  })
})

describe("labelLimits", () => {
  it("shows fewer top labels on a large graph", () => {
    expect(labelLimits(false).top).toBe(40)
    expect(labelLimits(true).top).toBe(24)
  })
})
