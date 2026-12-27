import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const ORG = "a1b2c3d4-e5f6-4789-a012-3456789abcde"
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "design",
    provider: "claude",
    connection: "con_abc123",
    ...scope,
  })

describe("Claude source scope", () => {
  it("accepts an organization, with or without a list of artifacts", () => {
    expect(entry({ organization: ORG }).ok).toBe(true)
    expect(entry({ organization: ORG, artifacts: ["cart_01A"] }).ok).toBe(true)
  })

  it.each([
    ["no organization", { artifacts: ["cart_01A"] }],
    ["an organization in capitals", { organization: ORG.toUpperCase() }],
    ["a path as the organization", { organization: "../x" }],
    ["an empty list", { organization: ORG, artifacts: [] }],
    ["a path as an artifact", { organization: ORG, artifacts: ["cart_/.."] }],
    ["a chat id", { organization: ORG, artifacts: ["claude_chat_01A"] }],
    [
      "one id two times",
      { organization: ORG, artifacts: ["cart_1", "cart_1"] },
    ],
    ["another key", { organization: ORG, chats: true }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the scope", () => {
    expect(summarizeSourceScope("claude", { organization: ORG })).toBe(
      "All artifacts shared with the organization",
    )
    expect(
      summarizeSourceScope("claude", {
        organization: ORG,
        artifacts: ["cart_1", "cart_2"],
      }),
    ).toBe("2 artifacts")
  })
})
