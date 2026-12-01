import { readdirSync } from "node:fs"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import * as observability from "../../observability/logger.js"
import { decodeScipIndex } from "../graph/scipProto.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { runScipIndexer } from "./scipIndexers.js"

// ADR-079, decision 5: each indexer runs with no network. It writes an index
// or emits the clean skip `codesearch.index.scip.skipped`; it never fails for
// a missing network. The codesearch lanes run this file in the test image with
// `--network none` (run-vitest-docker.sh). Each fixture in
// test/fixtures/offline/ names a dependency that is not on disk.

afterEach(() => vi.restoreAllMocks())

describe("the codesearch image lane", () => {
  it("has no network: only the loopback interface", () => {
    expect(readdirSync("/sys/class/net")).toEqual(["lo"])
  })
})

describe("each real indexer with no network and a dependency that is not on disk", () => {
  it.each<{
    fixture: string
    indexerId: ScipIndexerId
    expected: { symbol: RegExp } | { skip: string }
  }>([
    { fixture: "go", indexerId: "go", expected: { symbol: /Greet\(\)/ } },
    { fixture: "rust", indexerId: "rust", expected: { symbol: /greet\(\)/ } },
    {
      fixture: "ts",
      indexerId: "typescript",
      expected: { symbol: /greet\(\)/ },
    },
    { fixture: "python", indexerId: "python", expected: { symbol: /greet/ } },
    {
      fixture: "java-maven",
      indexerId: "java",
      expected: { skip: "build_failed" },
    },
    { fixture: "dotnet", indexerId: "dotnet", expected: { symbol: /Greet/ } },
    { fixture: "dart", indexerId: "dart", expected: { symbol: /greet/ } },
    { fixture: "ruby", indexerId: "ruby", expected: { symbol: /greet/ } },
    {
      fixture: "php",
      indexerId: "php",
      expected: { skip: "no_vendor_directory" },
    },
    { fixture: "clang", indexerId: "clang", expected: { symbol: /greet/ } },
    { fixture: "debian", indexerId: "debian", expected: { symbol: /fx/ } },
  ])(
    "$indexerId indexes or skips cleanly",
    { timeout: 300_000 },
    async ({ fixture, indexerId, expected }) => {
      const directory = await mkdtemp(join(tmpdir(), "ctxpipe-offline-scip-"))
      const info = vi.spyOn(observability.log, "info")
      try {
        const checkoutPath = join(directory, "checkout")
        await cp(
          fileURLToPath(
            new URL(
              `../../../test/fixtures/offline/${fixture}/`,
              import.meta.url,
            ),
          ),
          checkoutPath,
          { recursive: true },
        )
        if (indexerId === "clang")
          await writeFile(
            join(checkoutPath, "compile_commands.json"),
            JSON.stringify([
              {
                directory: checkoutPath,
                command: "cc -c main.c -o main.o",
                file: "main.c",
              },
            ]),
          )
        const shardPath = join(directory, `${indexerId}.scip`)

        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual({})

        const documents = (decodeScipIndex(await readFile(shardPath))
          .documents ?? []) as { symbols?: { symbol: string }[] }[]
        const symbols = documents.flatMap((document) =>
          (document.symbols ?? []).map(({ symbol }) => symbol),
        )
        const skipped = info.mock.calls
          .map(([event]) => event as { step?: string; reason?: string })
          .filter((event) => event.step === "codesearch.index.scip.skipped")
          .map((event) => event.reason)
        if ("skip" in expected) {
          expect(skipped).toEqual([expected.skip])
        } else {
          expect(skipped).toEqual([])
          expect(symbols).toContainEqual(expect.stringMatching(expected.symbol))
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )
})
