import { describe, expect, it } from "vitest"

import {
  chooseRobustFocusFitIndices,
  focusFitCoordinates,
} from "./knowledgeGraphFocusFit"

describe("chooseRobustFocusFitIndices", () => {
  it("keeps small focus sets intact", () => {
    const indices = [1, 2, 3, 4]
    const result = chooseRobustFocusFitIndices(indices, (index) => [index, 0])

    expect(result).toEqual(indices)
  })

  it("keeps most nodes instead of collapsing to a tiny dense cluster", () => {
    const indices = Array.from({ length: 24 }, (_, index) => index)
    const result = chooseRobustFocusFitIndices(indices, (index) => [index, 0])

    expect(result).toHaveLength(18)
    expect(result).toEqual(Array.from({ length: 18 }, (_, index) => index + 3))
  })

  it("trims distant positional outliers", () => {
    const indices = Array.from({ length: 24 }, (_, index) => index)
    const result = chooseRobustFocusFitIndices(indices, (index) =>
      index >= 20 ? [1000 + index, 1000 + index] : [index, index % 3],
    )

    expect(result).toHaveLength(18)
    expect(result).not.toContain(20)
    expect(result).not.toContain(21)
    expect(result).not.toContain(22)
    expect(result).not.toContain(23)
  })

  it("falls back to the minimum useful set when positions are unavailable", () => {
    const indices = Array.from({ length: 24 }, (_, index) => index)
    const result = chooseRobustFocusFitIndices(indices, () => undefined)

    expect(result).toEqual(Array.from({ length: 12 }, (_, index) => index))
  })

  it("gives the position of each point, and skips a point with none", () => {
    expect(
      focusFitCoordinates([2, 3, 4], (index) =>
        index === 3 ? undefined : [index, index * 10],
      ),
    ).toEqual([2, 20, 4, 40])
  })

  it("leaves out the distant points with the robust strategy", () => {
    const indices = Array.from({ length: 24 }, (_, index) => index)
    const coordinates = focusFitCoordinates(
      indices,
      (index) =>
        index >= 20 ? [1000 + index, 1000 + index] : [index, index % 3],
      { strategy: "robust" },
    )

    expect(coordinates).toHaveLength(36)
    expect(Math.max(...coordinates)).toBeLessThan(20)
  })
})
