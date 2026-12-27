import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "prod",
    provider: "datadog",
    connection: "con_abc123",
    ...scope,
  })

describe("Datadog source scope", () => {
  it("accepts teams, services, notebooks, or all of them", () => {
    expect(entry({ teams: ["payments"] }).ok).toBe(true)
    expect(entry({ services: ["checkout-api", "Web/Front:v2"] }).ok).toBe(true)
    expect(entry({ notebooks: [123456] }).ok).toBe(true)
    expect(entry({ teams: ["a"], services: ["b"], notebooks: [1] }).ok).toBe(
      true,
    )
  })

  it.each([
    ["nothing", {}],
    ["empty lists", { teams: [], services: [], notebooks: [] }],
    ["a team two times, in another case", { teams: ["payments", "Payments"] }],
    ["a comma, which separates tags", { teams: ["a,team:b"] }],
    ["a path", { services: ["../x"] }],
    ["a notebook URL", { notebooks: ["https://app.datadoghq.com/notebook/1"] }],
    ["a notebook two times", { notebooks: [1, 1] }],
    ["a site", { teams: ["a"], site: "evil.example" }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the scope", () => {
    expect(
      summarizeSourceScope("datadog", {
        teams: ["a"],
        services: ["b", "c"],
        notebooks: [1],
      }),
    ).toBe("1 team, 2 services, 1 notebook")
  })
})
