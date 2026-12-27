import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const project = (over: Record<string, unknown> = {}) => ({
  id: "11111111-2222-4333-8444-555555555555",
  name: "Web Shop",
  include: ["work-items", "wiki"],
  ...over,
})
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "boards",
    provider: "azure-devops",
    connection: "con_abc123",
    ...scope,
  })

describe("Azure DevOps source scope", () => {
  it("accepts projects of an organization", () => {
    expect(entry({ organization: "acme-2", projects: [project()] }).ok).toBe(
      true,
    )
  })

  it.each([
    ["no organization", { projects: [project()] }],
    // The name is a part of a request path and of a repository path.
    ...[
      "",
      "..",
      "acme/other",
      "acme%2fother",
      "acme.example.com",
      "acme@evil",
      "acme?x=1",
      "acme#x",
      "-acme",
      "acme-",
      "Acme",
      "a".repeat(51),
      "acme\n",
    ].map((organization): [string, Record<string, unknown>] => [
      `the organization ${JSON.stringify(organization)}`,
      { organization, projects: [project()] },
    ]),
    ["no projects", { organization: "acme", projects: [] }],
    [
      "a project two times",
      { organization: "acme", projects: [project(), project()] },
    ],
    [
      "a path as a project id",
      { organization: "acme", projects: [project({ id: "../_apis" })] },
    ],
    [
      "a project with no content",
      { organization: "acme", projects: [project({ include: [] })] },
    ],
    [
      "content that ctxpipe does not read",
      { organization: "acme", projects: [project({ include: ["repos"] })] },
    ],
    [
      "an unknown key",
      { organization: "acme", projects: [project()], url: "https://x.test" },
    ],
  ] as Array<[string, Record<string, unknown>]>)("rejects %s", (_, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the projects", () => {
    expect(
      summarizeSourceScope("azure-devops", {
        organization: "acme",
        projects: [project()],
      }),
    ).toBe("1 Azure DevOps project of acme")
  })
})
