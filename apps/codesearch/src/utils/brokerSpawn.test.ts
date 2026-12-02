import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"

import { describe, expect, it } from "vitest"

import {
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  ZOEKT_HOT_DIR,
  ZOEKT_INDEX_DIR,
} from "../config/paths.js"
import { assertBrokerArgv, spawnBroker } from "./brokerSpawn.js"

describe("assertBrokerArgv", () => {
  it.each([
    ["the repository cache", join(REPO_CACHE_DIR, "a", "b", "checkouts")],
    ["the indexer cache", join(INDEXER_CACHE_DIR, "a", "b", "home")],
    ["the Zoekt index", join(ZOEKT_INDEX_DIR, ".build", "x")],
    ["the hot Zoekt folder", join(ZOEKT_HOT_DIR, "x.zoekt")],
    ["a flag value", `--output=${join(REPO_CACHE_DIR, "a", "out.scip")}`],
  ])("refuses a path below %s", (_, part) => {
    expect(() => assertBrokerArgv(["tool", part])).toThrow(/data path/)
  })

  it("accepts a relative path, a data folder itself, and a commit", () => {
    expect(() =>
      assertBrokerArgv([
        "git",
        "-C",
        REPO_CACHE_DIR,
        "../../jobs/x",
        "4b825dc6",
      ]),
    ).not.toThrow()
  })

  it.each([
    "scip-go",
    "scip_dart",
    "/opt/dotnet-tools/scip-dotnet",
    "pyrefly",
    "rust-analyzer",
    "debian-lsp",
    "zoekt-index",
    "ast-grep",
  ])("refuses %s as the command: it runs only in the sandbox", (command) => {
    expect(() => assertBrokerArgv([command, "index"])).toThrow(
      /only in the checkout sandbox/,
    )
  })

  it("accepts the wrapper that starts a job", () => {
    expect(() =>
      assertBrokerArgv(["checkout-sandbox", "run", "--", "scip-go", "index"]),
    ).not.toThrow()
  })

  it("starts nothing when the argv is refused", () => {
    expect(() =>
      spawnBroker(["true", join(REPO_CACHE_DIR, "a")], { stdout: "ignore" }),
    ).toThrow(/data path/)
  })
})

describe("the spawn sites of codesearch", () => {
  it("start each child through spawnBroker", async () => {
    const src = join(import.meta.dirname, "..")
    const files = (await readdir(src, { recursive: true })).filter(
      (file) =>
        /\.ts$/.test(file) &&
        !/\.test\.ts$/.test(file) &&
        !file.startsWith(`test${"/"}`) &&
        !file.startsWith(`scipAccuracy${"/"}`),
    )
    const spawning: string[] = []
    for (const file of files) {
      const text = await readFile(join(src, file), "utf8")
      // A type-only import starts no child.
      if (
        /Bun\.spawn(Sync)?\(|^import (?!type )[^;]*"node:child_process"/m.test(
          text,
        )
      )
        spawning.push(relative(src, join(src, file)))
    }
    expect(spawning).toEqual(["utils/brokerSpawn.ts"])
  })

  // ADR-079: each SCIP indexer, each `zoekt-index` run and each `ast-grep`
  // search starts with `runInCheckoutSandbox`. A broker command runs only
  // git, `tar`, `chmod`, `du`, `flock` or the wrapper. A new file with a broker command fails this
  // test until it is reviewed.
  it("start no indexer, zoekt-index or ast-grep outside the checkout sandbox", async () => {
    const src = join(import.meta.dirname, "..")
    const files = (await readdir(src, { recursive: true })).filter(
      (file) =>
        /\.ts$/.test(file) &&
        !/\.test\.ts$/.test(file) &&
        !file.startsWith(`test${"/"}`) &&
        file !== `utils${"/"}brokerSpawn.ts`,
    )
    const commands: string[] = []
    for (const file of files) {
      const text = await readFile(join(src, file), "utf8")
      if (
        /\b(spawnBroker|spawnBrokerStreams|spawnBrokerChild|runBrokerCommand)\(/.test(
          text,
        )
      )
        commands.push(file)
    }
    expect(commands.sort()).toEqual([
      // `tar` of the cutover export and import.
      "cutover/transfer.ts",
      // `chmod` and `du` on the indexer cache.
      "domain/indexing/indexerCache.ts",
      // git of the broker, on the shared clone and the checkouts.
      "domain/indexing/phases.ts",
      "domain/repositories/resolveRef.ts",
      "domain/repositories/sharedCloneConfig.ts",
      "domain/repositories/worktrees.ts",
      // The checkout-sandbox wrapper, and its `reap` and `self-test`.
      "domain/sandbox/checkoutSandbox.ts",
      // The tree walks of the wrapper: `chown-tree`, `recover`, `remove-tree`.
      "domain/sandbox/ownership.ts",
      // `flock` holds the volume lock of the sandbox.
      "domain/sandbox/volumeLock.ts",
    ])
  })

  // ADR-079: each job of codesearch starts in the checkout sandbox. Only the
  // backend contract server, whose codesearch is not root, passes the test
  // stand-in to `createApp`. No production file can change the start path.
  it("let only the backend contract server change the start path of the jobs", async () => {
    const apps = join(import.meta.dirname, "..", "..", "..")
    const found: string[] = []
    for (const app of ["codesearch", "backend"]) {
      const src = join(apps, app, "src")
      for (const file of await readdir(src, { recursive: true })) {
        if (!/\.ts$/.test(file)) continue
        const text = await readFile(join(src, file), "utf8")
        const path = `${app}/src/${file}`
        if (/test\/directSandbox\.js"/.test(text)) found.push(`${path} imports`)
        if (/\buseSandboxRunner\(/.test(text)) found.push(`${path} sets`)
        // A call of createApp in a file that names a sandbox option.
        if (
          /(?<!function )\bcreateApp\(/.test(text) &&
          /\bsandbox\s*[:},]/.test(text)
        )
          found.push(`${path} passes`)
      }
    }
    // Tests in the codesearch image call the stand-in directly.
    expect(
      found
        .filter(
          (entry) => !/^codesearch\/src\/.*\.test\.ts imports$/.test(entry),
        )
        .sort(),
    ).toEqual([
      "backend/src/test/codesearch-contract-server.ts imports",
      "backend/src/test/codesearch-contract-server.ts passes",
      "codesearch/src/app/app.ts sets",
      "codesearch/src/domain/sandbox/checkoutSandbox.ts sets",
    ])
  })
})
