import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  definitionsDocument,
  emptyOccurrencesDocument,
} from "../../test/scipFixtures.js"
import { executeScipGraphQuery } from "./executeGraphPrimitive.js"
import {
  assertScipIndex,
  decodeScipIndex,
  encodeScipIndex,
  mergeScipShardFiles,
  prefixScipDocumentPaths,
  SCIP_LIMITS,
} from "./scipProto.js"

describe("SCIP protobuf helpers", () => {
  it("encodes an empty index for repositories without detected languages", () => {
    expect(
      decodeScipIndex(encodeScipIndex({ documents: [], externalSymbols: [] })),
    ).toEqual({ documents: [], externalSymbols: [] })
  })

  it("dedupes shards without decoding, keeping the first document per path and symbol per name", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-merge-"))
    const shards = [
      {
        documents: [{ relativePath: "packages/core/a.ts" }],
        externalSymbols: [{ symbol: "npm dep 1.0 Foo#" }],
      },
      {
        documents: [
          { relativePath: "packages/core/a.ts", symbols: [{ symbol: "dup" }] },
          { relativePath: "cmd/main.go" },
        ],
        externalSymbols: [
          { symbol: "npm dep 1.0 Foo#" },
          { symbol: "gomod example.com/pkg Foo#" },
        ],
      },
    ]
    try {
      const shardPaths = await Promise.all(
        shards.map(async (shard, i) => {
          const path = join(directory, `${i}.scip`)
          await writeFile(path, encodeScipIndex(shard))
          return path
        }),
      )
      const outputPath = join(directory, "index.scip")

      await mergeScipShardFiles(shardPaths, outputPath, { dedupe: true })

      expect(decodeScipIndex(await readFile(outputPath))).toEqual({
        documents: [
          { relativePath: "packages/core/a.ts", occurrences: [], symbols: [] },
          { relativePath: "cmd/main.go", occurrences: [], symbols: [] },
        ],
        externalSymbols: [
          expect.objectContaining({ symbol: "npm dep 1.0 Foo#" }),
          expect.objectContaining({ symbol: "gomod example.com/pkg Foo#" }),
        ],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("concatenates language shards when not deduping", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-merge-"))
    try {
      const shardPaths = await Promise.all(
        ["go", "typescript"].map(async (language) => {
          const path = join(directory, `${language}.scip`)
          await writeFile(
            path,
            encodeScipIndex({ documents: [{ relativePath: "shared.gen" }] }),
          )
          return path
        }),
      )
      const outputPath = join(directory, "index.scip")

      await mergeScipShardFiles(shardPaths, outputPath, { dedupe: false })

      expect(
        decodeScipIndex(await readFile(outputPath)).documents,
      ).toHaveLength(2)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("rejects an index whose nested document is malformed", () => {
    const valid = encodeScipIndex({ documents: [{ relativePath: "a.ts" }] })
    // A document whose inner relative_path claims 5 bytes but carries 1.
    const malformed = new Uint8Array([0x12, 0x03, 0x0a, 0x05, 0x61])

    expect(() => assertScipIndex(valid)).not.toThrow()
    expect(() => assertScipIndex(malformed)).toThrow()
  })

  it("drops documents whose path ends outside the checkout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-contained-"))
    try {
      const checkoutPath = join(directory, "checkout")
      const outside = join(directory, "outside")
      await mkdir(join(checkoutPath, "src"), { recursive: true })
      await mkdir(outside)
      await writeFile(join(outside, "data.ts"), "export {}\n")
      await writeFile(join(checkoutPath, "src", "main.ts"), "export {}\n")
      await symlink(outside, join(checkoutPath, "linked"))
      await symlink(join(outside, "data.ts"), join(checkoutPath, "link.ts"))
      const shardPath = join(directory, "0.scip")
      await writeFile(
        shardPath,
        encodeScipIndex({
          documents: [
            { relativePath: "src/main.ts" },
            { relativePath: "/abs/data.ts" },
            { relativePath: "../outside/data.ts" },
            { relativePath: "src/../../outside/data.ts" },
            { relativePath: "linked/data.ts" },
            { relativePath: "link.ts" },
            { relativePath: "src/generated.ts" },
          ],
          externalSymbols: [],
        }),
      )
      const outputPath = join(directory, "index.scip")

      await mergeScipShardFiles([shardPath], outputPath, {
        dedupe: false,
        checkoutPath,
      })

      expect(
        decodeScipIndex(await readFile(outputPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["src/main.ts", "src/generated.ts"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("drops documents with a .git segment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-git-"))
    try {
      const checkoutPath = join(directory, "checkout")
      await mkdir(join(checkoutPath, ".git"), { recursive: true })
      await writeFile(join(checkoutPath, ".git", "config"), "[core]\n")
      await symlink(".git", join(checkoutPath, "git-dir"))
      const shardPath = join(directory, "0.scip")
      await writeFile(
        shardPath,
        encodeScipIndex({
          documents: [
            { relativePath: "src/main.ts" },
            { relativePath: ".git/config" },
            { relativePath: "sub/.GIT/hook.ts" },
            { relativePath: "git-dir/config" },
          ],
          externalSymbols: [],
        }),
      )
      const outputPath = join(directory, "index.scip")

      await mergeScipShardFiles([shardPath], outputPath, {
        dedupe: false,
        checkoutPath,
      })

      expect(
        decodeScipIndex(await readFile(outputPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["src/main.ts"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("drops a document with more than one path, so the graph reads only checked paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-paths-"))
    try {
      const checkoutPath = join(directory, "checkout")
      await mkdir(join(checkoutPath, "src"), { recursive: true })
      await mkdir(join(checkoutPath, ".git"))
      await writeFile(join(checkoutPath, "src", "main.ts"), "export {}\n")
      // A safe first path, then an unsafe last path, which the decoder keeps.
      const shardPath = join(directory, "go.scip")
      await writeFile(
        shardPath,
        Buffer.concat([
          definitionsDocument("src/main.ts", 1),
          definitionsDocument("src/main.ts", 1, "/etc/passwd"),
          definitionsDocument("src/main.ts", 1, "../outside/data.ts"),
          definitionsDocument("src/main.ts", 1, ".git/config"),
        ]),
      )
      const outputPath = join(directory, "index.scip")
      const filePaths = async (scipIndexPath: string) =>
        (
          await executeScipGraphQuery({
            primitive: "find_symbol",
            scipIndexPath,
            repoPath: checkoutPath,
          })
        ).results.map((result) => result.file_path)

      const { droppedEntries } = await mergeScipShardFiles(
        [shardPath],
        outputPath,
        { dedupe: false, checkoutPath },
      )

      expect(droppedEntries).toBe(3)
      expect(await filePaths(outputPath)).toEqual(["src/main.ts"])
      // The graph read refuses the same documents in a shard that no merge read.
      expect(await filePaths(shardPath)).toEqual(["src/main.ts"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("drops a document above the decode budget and keeps the others", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-budget-"))
    try {
      const shardPath = join(directory, "go.scip")
      await writeFile(
        shardPath,
        Buffer.concat([
          definitionsDocument("src/main.ts", 1),
          // About 154 MB of decode estimate: above the 128 MiB of an entry.
          emptyOccurrencesDocument("src/large.ts", 600_000),
        ]),
      )
      const outputPath = join(directory, "index.scip")

      const { droppedEntries } = await mergeScipShardFiles(
        [shardPath],
        outputPath,
        { dedupe: false },
      )

      expect(droppedEntries).toBe(1)
      expect(
        decodeScipIndex(await readFile(outputPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["src/main.ts"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("keeps the fields that fit in the read limit of a merged index, in order", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-merged-size-"))
    try {
      const shardPaths = [
        join(directory, "go.scip"),
        join(directory, "rust.scip"),
      ]
      const first = definitionsDocument("cmd/main.go", 2)
      const second = definitionsDocument("src/lib.rs", 2)
      await writeFile(shardPaths[0] ?? "", first)
      await writeFile(shardPaths[1] ?? "", second)
      const outputPath = join(directory, "index.scip")

      // A read limit that holds one shard, and not both.
      const { droppedEntries } = await mergeScipShardFiles(
        shardPaths,
        outputPath,
        {
          dedupe: false,
          limits: {
            ...SCIP_LIMITS,
            fileBytes: first.byteLength + second.byteLength - 1,
          },
        },
      )

      expect(droppedEntries).toBe(1)
      expect(
        decodeScipIndex(await readFile(outputPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["cmd/main.go"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("prefixes the path of each kept document, and drops a document with two paths", () => {
    const prefixed = prefixScipDocumentPaths(
      Buffer.concat([
        definitionsDocument("src/lib.rs", 1),
        definitionsDocument("src/main.rs", 1, "../../etc/passwd"),
      ]),
      "crates/core",
    )

    expect(prefixed.droppedEntries).toBe(1)
    expect(decodeScipIndex(prefixed.bytes).documents).toEqual([
      expect.objectContaining({
        relativePath: "crates/core/src/lib.rs",
        occurrences: [expect.objectContaining({ range: [0, 4, 20] })],
      }),
    ])
  })

  it("keeps the prefixed documents that fit in the read limit, in order", () => {
    const shard = Buffer.concat(
      Array.from({ length: 100 }, (_, at) => definitionsDocument(`${at}`, 0)),
    )
    const prefix = "p".repeat(1024)
    // The input holds 100 short paths; the output holds 9 long ones.
    const fileBytes = 9 * 1040

    const prefixed = prefixScipDocumentPaths(shard, prefix, {
      ...SCIP_LIMITS,
      fileBytes,
    })

    expect(prefixed.bytes.byteLength).toBeLessThanOrEqual(fileBytes)
    expect(prefixed.droppedEntries).toBe(91)
    expect(
      decodeScipIndex(prefixed.bytes).documents?.map(
        (document) => (document as { relativePath: string }).relativePath,
      ),
    ).toEqual(Array.from({ length: 9 }, (_, at) => `${prefix}/${at}`))
  })

  it("counts in the budget only the fields that the merge writes, not a duplicate", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-merge-dedupe-"))
    try {
      const shared = definitionsDocument("packages/core/a.ts", 2)
      const own = definitionsDocument("packages/app/b.ts", 2)
      const shardPaths = [
        join(directory, "core.scip"),
        join(directory, "app.scip"),
      ]
      await writeFile(shardPaths[0] ?? "", shared)
      // The second project indexes the project that it references again.
      await writeFile(shardPaths[1] ?? "", Buffer.concat([shared, own]))
      const outputPath = join(directory, "index.scip")

      // A read limit that holds each document once.
      const { droppedEntries } = await mergeScipShardFiles(
        shardPaths,
        outputPath,
        {
          dedupe: true,
          limits: {
            ...SCIP_LIMITS,
            fileBytes: shared.byteLength + own.byteLength,
          },
        },
      )

      expect(droppedEntries).toBe(0)
      expect(
        decodeScipIndex(await readFile(outputPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["packages/core/a.ts", "packages/app/b.ts"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
