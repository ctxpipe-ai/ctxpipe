import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"

import { expect, it } from "vitest"

// ADR-079: each SCIP indexer, each `zoekt-index` run and each `ast-grep`
// search starts with `runInCheckoutSandbox`. Each other file of codesearch
// that starts a process is in this list, with the commands that it starts.
// A new file that starts a process fails this test until it is reviewed.
const ALLOWED_START_FILES = [
  // `tar` of the cutover export and import.
  "cutover/transfer.ts",
  // `chmod` and `du` on the indexer cache.
  "domain/indexing/indexerCache.ts",
  // git of the broker, on the shared clone and the checkouts.
  "domain/indexing/phases.ts",
  "domain/repositories/resolveRef.ts",
  "domain/repositories/sharedCloneConfig.ts",
  "domain/repositories/worktrees.ts",
  // The wrapper itself, and its `reap` and `self-test` commands.
  "domain/sandbox/checkoutSandbox.ts",
  // `flock` holds the volume lock.
  "domain/sandbox/volumeLock.ts",
  // The SCIP accuracy harness: a developer tool, not in the service.
  "scipAccuracy/harness.ts",
]

it("starts each indexer, zoekt-index and ast-grep only in the checkout sandbox", async () => {
  const src = join(import.meta.dirname, "..", "..")
  const entries = await readdir(src, { withFileTypes: true, recursive: true })
  const starters: string[] = []
  for (const entry of entries) {
    const path = relative(src, join(entry.parentPath, entry.name))
    if (
      !entry.isFile() ||
      !path.endsWith(".ts") ||
      path.endsWith(".test.ts") ||
      path.startsWith("test/")
    )
      continue
    const text = await readFile(join(src, path), "utf8")
    if (/\bBun\.(spawn|spawnSync|\$)\b|"node:child_process"/.test(text))
      starters.push(path)
  }
  expect(starters.sort()).toEqual(ALLOWED_START_FILES)
})
