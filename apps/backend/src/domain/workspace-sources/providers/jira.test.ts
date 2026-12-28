import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"
import {
  JIRA_SOURCE_MAX_CUSTOM_FIELDS,
  JIRA_SOURCE_MAX_PROJECTS,
} from "./jira.js"

const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "tracker",
    provider: "jira",
    connection: "con_abc123",
    ...scope,
  })
const keys = (count: number) =>
  Array.from({ length: count }, (_, index) => `P${index}`)
const fields = (count: number) =>
  Array.from({ length: count }, (_, index) => `customfield_${10_000 + index}`)

describe("Jira source scope", () => {
  it("accepts project keys, with or without custom fields, up to the caps", () => {
    expect(entry({ projects: ["ENG", "MY_TEAM"] }).ok).toBe(true)
    expect(
      entry({
        projects: keys(JIRA_SOURCE_MAX_PROJECTS),
        customFields: fields(JIRA_SOURCE_MAX_CUSTOM_FIELDS),
      }).ok,
    ).toBe(true)
  })

  it.each([
    ["no projects", {}],
    ["an empty list", { projects: [] }],
    ["a project two times", { projects: ["ENG", "ENG"] }],
    ["a key in lowercase", { projects: ["eng"] }],
    ["a path in a key", { projects: ["../ENG"] }],
    ["too many projects", { projects: keys(JIRA_SOURCE_MAX_PROJECTS + 1) }],
    [
      "too many custom fields",
      {
        projects: ["ENG"],
        customFields: fields(JIRA_SOURCE_MAX_CUSTOM_FIELDS + 1),
      },
    ],
    [
      "the name of a custom field",
      { projects: ["ENG"], customFields: ["Team"] },
    ],
    ["an unknown key", { projects: ["ENG"], jql: "assignee = me" }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the projects", () => {
    expect(summarizeSourceScope("jira", { projects: ["ENG"] })).toMatch(/ENG|1/)
  })
})
