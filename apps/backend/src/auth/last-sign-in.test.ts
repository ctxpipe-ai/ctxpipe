import { describe, expect, it } from "vitest"

import { placeFromHeaders } from "./last-sign-in.js"

const place = (headers: Record<string, string>) =>
  placeFromHeaders(new Headers(headers))

describe("placeFromHeaders", () => {
  it("gives no place without headers", () => {
    expect(placeFromHeaders(undefined)).toEqual({
      country: null,
      city: null,
      latitude: null,
      longitude: null,
    })
  })

  it("keeps only a two-letter country", () => {
    expect(place({ "cf-ipcountry": "au" }).country).toBe("AU")
    for (const country of ["XX", "T1", "AUS", ""])
      expect(place({ "cf-ipcountry": country }).country).toBeNull()
  })

  it("keeps coordinates only as a pair in range, rounded to 0.1 degree", () => {
    expect(
      place({ "cf-iplatitude": "-37.81361", "cf-iplongitude": "144.96306" }),
    ).toMatchObject({ latitude: -37.8, longitude: 145 })
    expect(
      place({ "cf-iplatitude": "-0.04", "cf-iplongitude": "0.04" }),
    ).toMatchObject({ latitude: 0, longitude: 0 })
    expect(place({ "cf-iplatitude": "51.5" })).toMatchObject({
      latitude: null,
      longitude: null,
    })
    for (const [lat, lon] of [
      ["91", "0"],
      ["0", "-180.5"],
      ["north", "0"],
    ])
      expect(
        place({ "cf-iplatitude": lat ?? "", "cf-iplongitude": lon ?? "" }),
      ).toMatchObject({ latitude: null, longitude: null })
  })

  it("keeps a city of at most 100 characters, decoded from UTF-8", () => {
    const asHeaderBytes = (text: string) =>
      Buffer.from(text, "utf8").toString("latin1")
    expect(place({ "cf-ipcity": asHeaderBytes("Zürich") }).city).toBe("Zürich")
    expect(place({ "cf-ipcity": asHeaderBytes("東京") }).city).toBe("東京")
    expect(place({ "cf-ipcity": "Wellington" }).city).toBe("Wellington")
    expect(place({ "cf-ipcity": "a".repeat(101) }).city).toBeNull()
  })
})
