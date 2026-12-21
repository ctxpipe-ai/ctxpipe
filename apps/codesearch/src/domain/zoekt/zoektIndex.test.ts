import { describe, expect, it } from "vitest"

import { zoektIndexArgv } from "./zoektIndex.js"

describe("zoektIndexArgv", () => {
  it("turns ctags off, so that zoekt-index starts no parser of the repository files", () => {
    // zoekt-index starts ctags when a binary named universal-ctags is on the
    // PATH. Before the runner puts the shards, nothing but zoekt-index may
    // read the checkout (ADR-081).
    expect(zoektIndexArgv("/out", "/meta.json")).toEqual([
      "zoekt-index",
      "-index",
      "/out",
      "-parallelism",
      "1",
      "-disable_ctags",
      "-meta",
      "/meta.json",
      ".",
    ])
  })
})
