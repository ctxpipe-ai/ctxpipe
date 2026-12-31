import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const PROJECT = {
  id: "0b000000-0000-4000-8000-000000000001",
  organization: "0a000000-0000-4000-8000-00000000000a",
  name: "acme/web:package.json",
}
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "risks",
    provider: "snyk",
    connection: "con_abc123",
    ...scope,
  })

describe("Snyk source scope", () => {
  it("accepts projects with their organization, and writes each id in lower case", () => {
    const parsed = entry({
      projects: [{ ...PROJECT, id: PROJECT.id.toUpperCase() }],
    })
    expect(parsed).toMatchObject({
      ok: true,
      entry: { scope: { projects: [PROJECT] } },
    })
    expect(summarizeSourceScope("snyk", { projects: [PROJECT] })).toBe(
      "1 Snyk project",
    )
  })

  it.each([
    ["no projects", {}],
    ["an empty list", { projects: [] }],
    ["a project two times", { projects: [PROJECT, PROJECT] }],
    ["a path in an id", { projects: [{ ...PROJECT, id: "../x" }] }],
    [
      "a project with no organization",
      { projects: [{ id: PROJECT.id, name: "web" }] },
    ],
    ["an unknown key", { projects: [PROJECT], severity: "high" }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })
})
