import { describe, expect, it } from "vitest"

import { graphHighlight } from "./graph-highlight"

// 0 - 1 - 2 - 3, observed at 10, 20 and at no known time.
const graph = {
  links: Float32Array.from([0, 1, 1, 2, 2, 3]),
  linkTimes: [10, 20, null],
}

describe("graphHighlight", () => {
  it("dims nothing with no selection and no range", () => {
    expect(graphHighlight(graph, null, null)).toBeNull()
  })

  it("keeps the selected points and the links between them", () => {
    expect(graphHighlight(graph, [1, 2, 3], null)).toEqual({
      points: [1, 2, 3],
      links: [1, 2],
    })
  })

  it("keeps the links in the time range, with its two ends, and their points", () => {
    expect(graphHighlight(graph, null, { from: 10, to: 19 })).toEqual({
      points: [0, 1],
      links: [0],
    })
    expect(graphHighlight(graph, null, { from: 10, to: 20 })).toEqual({
      points: [0, 1, 2],
      links: [0, 1],
    })
  })

  it("dims all points when no link is in the range", () => {
    expect(graphHighlight(graph, null, { from: 11, to: 19 })).toEqual({
      points: [],
      links: [],
    })
  })

  it("keeps only what passes the selection and the range", () => {
    expect(graphHighlight(graph, [1, 2, 3], { from: 15, to: 25 })).toEqual({
      points: [1, 2],
      links: [1],
    })
  })
})
