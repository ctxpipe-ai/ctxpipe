import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

// ADR-079: each job of codesearch starts in the checkout sandbox. The native
// codesearch of the backend contracts is not root, so only its server sets
// the test stand-in of codesearch as the start path of its jobs. Those contracts test the
// HTTP contract; the codesearch image lane proves the sandbox. The codesearch
// test `brokerSpawn.test.ts` checks the codesearch side.
describe("the codesearch sandbox in the backend", () => {
  it("only the codesearch contract server imports the stand-in or sets the start path", async () => {
    const src = join(import.meta.dirname, "..")
    const found: string[] = []
    for (const file of await readdir(src, { recursive: true })) {
      if (!/\.ts$/.test(file)) continue
      const text = await readFile(join(src, file), "utf8")
      // A codesearch test helper can set the start path when it loads.
      if (/codesearch\/src\/test\//.test(text)) found.push(`${file} imports`)
      if (/\buseSandboxRunner\(/.test(text)) found.push(`${file} sets`)
    }
    expect(found.sort()).toEqual([
      "test/codesearch-contract-server.ts imports",
      "test/codesearch-contract-server.ts sets",
    ])
  })
})
