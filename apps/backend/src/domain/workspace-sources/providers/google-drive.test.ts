import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const file = (id: string, title = "Launch plan") => ({ id, title })
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "docs",
    provider: "google-drive",
    connection: "con_abc123",
    ...scope,
  })

describe("Google Drive source scope", () => {
  it("accepts picked files", () => {
    expect(entry({ files: [file("1AbcDEF_ghi-01")] }).ok).toBe(true)
  })

  it.each([
    ["no files", {}],
    ["an empty list", { files: [] }],
    [
      "a file two times",
      { files: [file("1AbcDEFghi01"), file("1AbcDEFghi01")] },
    ],
    ["a path in an id", { files: [file("../1AbcDEFghi01")] }],
    ["an id without a title", { files: [{ id: "1AbcDEFghi01" }] }],
    ["an empty title", { files: [file("1AbcDEFghi01", " ")] }],
    ["an unknown key", { files: [file("1AbcDEFghi01")], folders: ["x"] }],
  ])("rejects %s", (_name, scope) => {
    expect(entry(scope).ok).toBe(false)
  })

  it("summarizes the files", () => {
    expect(
      summarizeSourceScope("google-drive", { files: [file("1AbcDEFghi01")] }),
    ).toBe("1 Google Drive file")
    expect(
      summarizeSourceScope("google-drive", {
        files: [file("1AbcDEFghi01"), file("1AbcDEFghi02")],
      }),
    ).toBe("2 Google Drive files")
  })
})
