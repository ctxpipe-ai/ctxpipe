import { execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  definitionsDocument,
  documentedSymbol,
  emptyExternalSymbols,
  emptyOccurrencesDocument,
  packedRangeDocument,
} from "../../test/scipFixtures.js"
import {
  decodeScipField,
  decodeScipIndex,
  scipIndexFields,
} from "../graph/scipProto.js"

/*
 * The decode budget of a SCIP index (ADR-081, decision 2: the output of a
 * run is hostile data). Each case runs the public import path or the graph
 * load in a child process with a fixed heap of 192 MiB, so that an index
 * whose decode does not fit ends that child, not the test process. A small
 * document of empty occurrences expands to about 120 to 250 bytes of heap
 * for each 2 bytes on the wire.
 */

const HEAP_MIB = 192

let root: string
let bundleDir: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-scip-budget-"))
  bundleDir = join(root, "bundle")
  // Node runs no TypeScript, so Bun bundles the modules for the child.
  execFileSync(
    "bun",
    [
      "build",
      fileURLToPath(new URL("./phases.ts", import.meta.url)),
      fileURLToPath(
        new URL("../graph/executeGraphPrimitive.ts", import.meta.url),
      ),
      fileURLToPath(new URL("../graph/scipProto.ts", import.meta.url)),
      "--target=node",
      `--outdir=${bundleDir}`,
      "--entry-naming=[name].mjs",
    ],
    { stdio: "pipe" },
  )
  await writeFile(
    join(bundleDir, "child.mjs"),
    `const [mode, path, checkoutPath] = process.argv.slice(2)
if (mode === "publish") {
  const { publishMergedScipIndex } = await import("./phases.mjs")
  const result = await publishMergedScipIndex({
    detectedLanguages: ["go"],
    shardPaths: [path],
    outputPath: path + ".merged",
    checkoutPath,
  })
  process.stdout.write("\\n" + JSON.stringify(result))
} else if (mode === "prefix") {
  const { readFile, writeFile } = await import("node:fs/promises")
  const { prefixScipDocumentPaths } = await import("./scipProto.mjs")
  await writeFile(
    path + ".merged",
    prefixScipDocumentPaths(await readFile(path), "crates/core").bytes,
  )
  process.stdout.write("\\n{}")
} else {
  const { executeScipGraphQuery } = await import("./executeGraphPrimitive.mjs")
  const result = await executeScipGraphQuery({
    primitive: "find_symbol",
    scipIndexPath: path,
    repoPath: checkoutPath,
  })
  process.stdout.write("\\n" + JSON.stringify({ ok: result.ok, index: result.index, results: result.results.length }))
}
`,
  )
}, 60_000)

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A large normal index: 2,000 documents with 100 definitions each. */
function largeNormalIndex(): Buffer {
  return Buffer.concat(
    Array.from({ length: 2_000 }, (_, at) =>
      definitionsDocument(`pkg${at}/file.go`, 100),
    ),
  )
}

async function runChild(
  mode: "publish" | "prefix" | "graph",
  index: Uint8Array,
): Promise<{ result: Record<string, unknown>; path: string }> {
  const directory = await mkdtemp(join(root, `${mode}-`))
  const checkoutPath = join(directory, "checkout")
  await mkdir(checkoutPath)
  const path = join(directory, "go.scip")
  await writeFile(path, index)
  const child = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${HEAP_MIB}`,
      join(bundleDir, "child.mjs"),
      mode,
      path,
      checkoutPath,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  expect(
    { status: child.status, signal: child.signal },
    child.stderr.slice(-2_000),
  ).toEqual({ status: 0, signal: null })
  // The log of the child can come first: the result is the last line.
  return {
    result: JSON.parse(child.stdout.trim().split("\n").at(-1) ?? ""),
    path,
  }
}

/**
 * The document paths and the count of external symbols of a merged index.
 * It decodes no external symbol.
 */
async function mergedEntries(
  path: string,
): Promise<{ documents: string[]; externalSymbols: number }> {
  const documents: string[] = []
  let externalSymbols = 0
  for (const { field, body } of scipIndexFields(
    await readFile(`${path}.merged`),
  )) {
    if (field === 3) externalSymbols++
    else if (field === 2 && body)
      documents.push(
        (decodeScipField(2, body) as { relativePath: string }).relativePath,
      )
  }
  return { documents, externalSymbols }
}

/**
 * Entries that the first version of the budget (nested messages only) let
 * through: a packed range of 8 million values (about 250 MB of heap), an
 * external symbol with 8 million empty documentation strings, and 20 million
 * empty external symbols. Each one passes `SCIP_LIMITS.entryHeapBytes` or
 * `SCIP_LIMITS.indexHeapBytes`.
 */
const valueFloods: Array<[string, () => Uint8Array, number]> = [
  ["a packed range", () => packedRangeDocument("gen/range.go", 8_000_000), 0],
  [
    "documentation strings",
    () => documentedSymbol("scip-go gomod example v1 Doc#", 8_000_000),
    1,
  ],
  [
    "empty external symbols",
    () => emptyExternalSymbols(20_000_000),
    20_000_000,
  ],
]

describe("the SCIP decode budget, in a child with a fixed heap", () => {
  it.each(valueFloods)(
    "merges a shard with %s, keeps the normal document, and drops the flood",
    async (_, flood, floodSymbols) => {
      const { result, path } = await runChild(
        "publish",
        Buffer.concat([definitionsDocument("cmd/main.go", 10), flood()]),
      )
      const merged = await mergedEntries(path)

      expect(result).toEqual({ shardCount: 1 })
      expect(merged.documents).toEqual(["cmd/main.go"])
      expect(merged.externalSymbols).toBeLessThan(Math.max(1, floodSymbols))
    },
    60_000,
  )

  it.each(valueFloods)(
    "prefixes the paths of a shard with %s, and drops the flood",
    async (_, flood, floodSymbols) => {
      const { path } = await runChild(
        "prefix",
        Buffer.concat([definitionsDocument("cmd/main.go", 10), flood()]),
      )
      const prefixed = await mergedEntries(path)

      expect(prefixed.documents).toEqual(["crates/core/cmd/main.go"])
      expect(prefixed.externalSymbols).toBeLessThan(Math.max(1, floodSymbols))
    },
    60_000,
  )

  it.each(valueFloods)(
    "loads a graph with %s, and reads the normal document",
    async (_, flood) => {
      const { result } = await runChild(
        "graph",
        Buffer.concat([definitionsDocument("cmd/main.go", 10), flood()]),
      )

      expect(result).toEqual({ ok: true, results: 10 })
    },
    60_000,
  )

  it("merges a shard with a document far above the budget, and drops only that document", async () => {
    const { result, path } = await runChild(
      "publish",
      Buffer.concat([
        definitionsDocument("cmd/main.go", 10),
        emptyOccurrencesDocument("gen/huge.go", 2_000_000),
      ]),
    )

    expect(result).toEqual({ shardCount: 1 })
    expect((await mergedEntries(path)).documents).toEqual(["cmd/main.go"])
  })

  it("merges a large normal index and a document at the budget (control)", async () => {
    const { result, path } = await runChild(
      "publish",
      Buffer.concat([
        largeNormalIndex(),
        emptyOccurrencesDocument("gen/limit.go", 500_000),
      ]),
    )

    expect(result).toEqual({ shardCount: 1 })
    expect(
      decodeScipIndex(await readFile(`${path}.merged`)).documents,
    ).toHaveLength(2_001)
  }, 60_000)

  it("loads a graph without a document far above the budget", async () => {
    const { result } = await runChild(
      "graph",
      Buffer.concat([
        definitionsDocument("cmd/main.go", 10),
        emptyOccurrencesDocument("gen/huge.go", 2_000_000),
      ]),
    )

    expect(result).toEqual({ ok: true, results: 10 })
  })

  it("keeps the documents that fit in the budget of an index, in order", async () => {
    // Each document has about 126 MB of estimate: 34 fit in 4 GiB.
    const { result } = await runChild(
      "graph",
      Buffer.concat([
        definitionsDocument("cmd/first.go", 10),
        ...Array.from({ length: 36 }, (_, at) =>
          emptyOccurrencesDocument(`gen/part${at}.go`, 490_000),
        ),
        definitionsDocument("cmd/last.go", 10),
      ]),
    )

    expect(result).toEqual({ ok: true, results: 10 })
  }, 120_000)

  it("loads the graph of a large normal index (control)", async () => {
    const { result } = await runChild("graph", largeNormalIndex())

    expect(result).toEqual({ ok: true, results: 50 })
  }, 60_000)
})
