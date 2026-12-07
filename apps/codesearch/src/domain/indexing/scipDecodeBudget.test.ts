import { execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { Writer } from "protobufjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { decodeScipIndex } from "../graph/scipProto.js"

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
  // Node runs no TypeScript, so Bun bundles the two modules for the child.
  execFileSync(
    "bun",
    [
      "build",
      fileURLToPath(new URL("./phases.ts", import.meta.url)),
      fileURLToPath(
        new URL("../graph/executeGraphPrimitive.ts", import.meta.url),
      ),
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

function field(number: number, body: Uint8Array): Uint8Array {
  return Writer.create()
    .uint32((number << 3) | 2)
    .bytes(body)
    .finish()
}

/** A document with `empty` empty occurrences (2 bytes each on the wire). */
function emptyOccurrences(path: string, empty: number): Uint8Array {
  const occurrences = Buffer.alloc(empty * 2)
  for (let at = 0; at < occurrences.length; at += 2) occurrences[at] = 0x12
  return field(
    2,
    Buffer.concat([
      Writer.create()
        .uint32((1 << 3) | 2)
        .string(path)
        .finish(),
      occurrences,
    ]),
  )
}

/** A normal document: `count` definitions with a range and a symbol. */
function normalDocument(path: string, count: number): Uint8Array {
  const writer = Writer.create()
    .uint32((1 << 3) | 2)
    .string(path)
  for (let line = 0; line < count; line++) {
    writer.uint32((2 << 3) | 2).fork()
    writer
      .uint32((1 << 3) | 2)
      .fork()
      .int32(line)
      .int32(4)
      .int32(20)
      .ldelim()
    writer
      .uint32((2 << 3) | 2)
      .string(`scip-go gomod example v1 ${path}/f${line}().`)
    writer.uint32(3 << 3).int32(1)
    writer.ldelim()
  }
  return field(2, writer.finish())
}

/** A large normal index: 2,000 documents with 100 definitions each. */
function largeNormalIndex(): Buffer {
  return Buffer.concat(
    Array.from({ length: 2_000 }, (_, at) =>
      normalDocument(`pkg${at}/file.go`, 100),
    ),
  )
}

async function runChild(
  mode: "publish" | "graph",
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
  return { result: JSON.parse(child.stdout.trim().split("\n").at(-1)!), path }
}

describe("the SCIP decode budget, in a child with a fixed heap", () => {
  it("merges a shard with a document far above the budget, and drops only that document", async () => {
    const { result, path } = await runChild(
      "publish",
      Buffer.concat([
        normalDocument("cmd/main.go", 10),
        emptyOccurrences("gen/huge.go", 2_000_000),
      ]),
    )

    expect(result).toEqual({ shardCount: 1 })
    expect(
      decodeScipIndex(await readFile(`${path}.merged`)).documents?.map(
        (document) => (document as { relativePath: string }).relativePath,
      ),
    ).toEqual(["cmd/main.go"])
  })

  it("merges a large normal index and a document at the budget (control)", async () => {
    const { result, path } = await runChild(
      "publish",
      Buffer.concat([
        largeNormalIndex(),
        emptyOccurrences("gen/limit.go", 500_000),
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
        normalDocument("cmd/main.go", 10),
        emptyOccurrences("gen/huge.go", 2_000_000),
      ]),
    )

    expect(result).toEqual({ ok: true, results: 10 })
  })

  it("refuses a graph whose documents are above the budget of an index in all", async () => {
    const { result } = await runChild(
      "graph",
      Buffer.concat(
        Array.from({ length: 17 }, (_, at) =>
          emptyOccurrences(`gen/part${at}.go`, 490_000),
        ),
      ),
    )

    expect(result).toEqual({ ok: false, index: "unreadable", results: 0 })
  })

  it("loads the graph of a large normal index (control)", async () => {
    const { result } = await runChild("graph", largeNormalIndex())

    expect(result).toEqual({ ok: true, results: 50 })
  }, 60_000)
})
