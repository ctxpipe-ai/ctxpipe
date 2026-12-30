import { describe, expect, it } from "vitest"

import { labelLimits, pointsToLabel, topByDegree } from "./graph-labels"

const degrees = [1, 9, 5, 5, 7]
const limits = { top: 2, inView: 1, selected: 3 }

describe("topByDegree", () => {
  it("sorts by degree, then by index, and stops at the limit", () => {
    expect(topByDegree(degrees, degrees.keys(), 4)).toEqual([1, 4, 2, 3])
  })
})

describe("pointsToLabel", () => {
  const top = topByDegree(degrees, degrees.keys(), limits.top)

  it("adds the points in view after the top points, each one time", () => {
    expect(pointsToLabel(degrees, top, [0, 1, 3], null, limits)).toEqual([
      1, 4, 3,
    ])
  })

  it("labels only the selected points while there is a selection", () => {
    expect(pointsToLabel(degrees, top, [0, 1, 3], [0, 2], limits)).toEqual([
      2, 0,
    ])
    expect(pointsToLabel(degrees, top, [0], [], limits)).toEqual([])
  })

  it("limits the labels of a large selection", () => {
    expect(pointsToLabel(degrees, top, [], [0, 1, 2, 3, 4], limits)).toEqual([
      1, 4, 2,
    ])
  })
})

describe("labelLimits", () => {
  it("shows fewer top labels on a large graph", () => {
    expect(labelLimits(false).top).toBe(40)
    expect(labelLimits(true).top).toBe(24)
  })
})
