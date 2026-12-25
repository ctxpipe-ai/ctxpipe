import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "errors",
    provider: "sentry",
    connection: "con_abc123",
    ...scope,
  })

describe("Sentry source scope", () => {
  it("accepts a list of project slugs", () => {
    expect(entry({ projects: ["web-app", "api_v2", "3d-viewer"] }).ok).toBe(
      true,
    )
  })

  it.each([
    ["no projects", {}],
    ["an empty list", { projects: [] }],
    ["a project two times", { projects: ["web-app", "web-app"] }],
    ["a path in a slug", { projects: ["../web-app"] }],
    ["an organization prefix", { projects: ["acme/web-app"] }],
    ["an upper-case slug", { projects: ["Web-App"] }],
    ["a project id in place of a slug", { projects: ["4501234"] }],
    ["an unknown key", { projects: ["web-app"], environments: ["production"] }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the project count", () => {
    expect(summarizeSourceScope("sentry", { projects: ["web-app"] })).toBe(
      "1 Sentry project",
    )
    expect(
      summarizeSourceScope("sentry", { projects: ["web-app", "api"] }),
    ).toBe("2 Sentry projects")
  })
})
