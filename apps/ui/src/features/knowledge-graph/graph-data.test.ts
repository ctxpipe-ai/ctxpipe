import { describe, expect, it } from "vitest"

import { buildGraphData, startPositions } from "./graph-data"

const point = (id: string, kind: string, degree: number) => ({
  id,
  label: id.toUpperCase(),
  kind,
  degree,
})
const link = (
  source: string,
  target: string,
  confidence: number | null = 0.8,
  lastObservedAtMs: number | null = 1,
) => ({ source, target, confidence, lastObservedAtMs })

describe("buildGraphData", () => {
  it("gives each kind a color and a cluster, the most frequent kind first", () => {
    const data = buildGraphData(
      [
        point("a", "Pattern", 1),
        point("b", "Service", 1),
        point("c", "Service", 1),
      ],
      [],
    )
    expect(data.kinds).toEqual([
      { kind: "Service", color: "#0f5fa8", points: [1, 2] },
      { kind: "Pattern", color: "#1378bb", points: [0] },
    ])
    expect(data.pointClusters).toEqual([1, 0, 0])
    expect([...data.pointColors.slice(4, 8)]).toEqual([
      expect.closeTo(0x0f / 255),
      expect.closeTo(0x5f / 255),
      expect.closeTo(0xa8 / 255),
      1,
    ])
  })

  it("uses the palette again after its last color", () => {
    const points = Array.from({ length: 11 }, (_, i) =>
      point(`${i}`, `K${i}`, 1),
    )
    const { kinds } = buildGraphData(points, [])
    expect(kinds[10]?.color).toBe(kinds[0]?.color)
  })

  it("writes each link as two point indices, and drops a link to an unknown point", () => {
    const data = buildGraphData(
      [point("a", "K", 1), point("b", "K", 1), point("c", "K", 1)],
      [
        link("c", "a", 0.5, 10),
        link("a", "gone", 0.6, 20),
        link("b", "c", 0.9, null),
      ],
    )
    expect([...data.links]).toEqual([2, 0, 1, 2])
    expect(data.linkTimes).toEqual([10, null])
    expect(data.linkWidths).toHaveLength(2)
  })

  it("leaves the width of a link with no confidence to the engine", () => {
    const data = buildGraphData(
      [point("a", "K", 1), point("b", "K", 1)],
      [link("a", "b", null), link("b", "a", 0.5)],
    )
    expect(data.linkWidths[0]).toBeNaN()
    expect(data.linkWidths[1]).toBe(0.5)
  })

  it("uses the ranges of a large graph only above 20,000 points", () => {
    const points = Array.from({ length: 20_001 }, (_, i) =>
      point(`${i}`, "K", i),
    )
    expect(buildGraphData(points.slice(1), []).degreeScale?.sizes).toEqual([
      4, 12,
    ])
    const large = buildGraphData(points, [link("0", "1")])
    expect(large.isLarge).toBe(true)
    expect(large.degreeScale?.sizes).toEqual([1, 22])
    expect(large.confidenceScale?.sizes).toEqual([0.25, 2.8])
  })
})

describe("the sizes of buildGraphData", () => {
  const rounded = (sizes: Float32Array) =>
    [...sizes].map((size) => Number(size.toFixed(3)))

  // The sizes that the canvas drew before cosmos.gl, for the same values.
  it("keeps the point sizes of the earlier canvas", () => {
    const points = [5, 4, 3, 3, 2, 1].map((degree, i) =>
      point(`${i}`, "K", degree),
    )
    expect(rounded(buildGraphData(points, []).pointSizes)).toEqual([
      12, 10.808, 8.906, 8.906, 6.453, 4,
    ])
  })

  it("keeps the link widths of the earlier canvas", () => {
    const links = [0.95, 0.9, 0.88, 0.85, 0.72, 0.68].map((confidence) =>
      link("a", "b", confidence),
    )
    const points = [point("a", "K", 1), point("b", "K", 1)]
    expect(rounded(buildGraphData(points, links).linkWidths)).toEqual([
      3.2, 2.814, 2.605, 2.287, 0.848, 0.5,
    ])
  })

  it("gives the smallest size when all the values are the same", () => {
    const points = [point("a", "K", 0), point("b", "K", 0)]
    expect([...buildGraphData(points, []).pointSizes]).toEqual([4, 4])
  })
})

describe("startPositions", () => {
  it("gives the same places for the same rows, and no two points one place", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `${i}`)
    const first = startPositions(ids, 2048, new Map())
    expect(startPositions(ids, 2048, new Map())).toEqual(first)
    const places = ids.map((_, i) => `${first[i * 2]},${first[i * 2 + 1]}`)
    expect(new Set(places).size).toBe(200)
  })

  it("keeps the place of a point that the last graph had", () => {
    const positions = startPositions(
      ["new", "old"],
      0,
      new Map([["old", [7, 9]]]),
    )
    expect([...positions.slice(2)]).toEqual([7, 9])
  })
})
