import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const A = "fol_AAAAAAAAAAAAAA"
const B = "fol_BBBBBBBBBBBBBB"
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "meetings",
    provider: "granola",
    connection: "con_abc123",
    ...scope,
  })

describe("Granola source scope", () => {
  it("accepts a list of folder ids", () => {
    expect(entry({ folders: [A, B] }).ok).toBe(true)
  })

  it.each([
    ["no folders", {}],
    ["an empty list", { folders: [] }],
    ["a value for all folders", { folders: "all" }],
    ["a folder two times", { folders: [A, A] }],
    ["a path in an id", { folders: ["fol_../../../../aa"] }],
    ["a name in place of an id", { folders: ["Product decisions"] }],
    ["an unknown key", { folders: [A], transcripts: true }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the folders", () => {
    expect(summarizeSourceScope("granola", { folders: [A] })).toBe(
      "1 Granola folder",
    )
    expect(summarizeSourceScope("granola", { folders: [A, B] })).toBe(
      "2 Granola folders",
    )
  })
})
