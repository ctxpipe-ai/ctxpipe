import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "outages",
    provider: "incident-io",
    connection: "con_abc123",
    ...scope,
  })

describe("incident.io source scope", () => {
  it("accepts a list of severity ids", () => {
    expect(entry({ severities: ["01FCNDV6P870EA6S7TK1DSYDG0"] }).ok).toBe(true)
  })

  it.each([
    ["no severities", {}],
    ["an empty list", { severities: [] }],
    ["a severity two times", { severities: ["01A", "01A"] }],
    ["a path in an id", { severities: ["../01A"] }],
    ["a name in place of an id", { severities: ["Very critical"] }],
    ["an unknown key", { severities: ["01A"], types: ["01B"] }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the severities", () => {
    expect(summarizeSourceScope("incident-io", { severities: ["01A"] })).toBe(
      "1 incident.io severity",
    )
    expect(
      summarizeSourceScope("incident-io", { severities: ["01A", "01B"] }),
    ).toBe("2 incident.io severities")
  })
})
