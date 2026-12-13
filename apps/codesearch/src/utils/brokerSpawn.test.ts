import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"

import { describe, expect, it } from "vitest"

import {
  DATA_VOLUME_DIR,
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  ZOEKT_HOT_DIR,
  ZOEKT_INDEX_DIR,
} from "../config/paths.js"
import {
  assertBrokerArgv,
  spawnBroker,
  withoutDataPaths,
} from "./brokerSpawn.js"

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
  // git, `tar`, `chmod`, `du`, `flock`, the wrapper, or `zoekt` for the load
  // test of a shard of an index run. A new file with a broker command fails
  // this test until it is reviewed.
  it("starts no indexer, zoekt-index or ast-grep outside the checkout sandbox", async () => {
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
        /\b(spawnBroker|spawnBrokerStreams|spawnBrokerChild|runBrokerCommand|spawnIsolatedTaskJob)\(/.test(
          text,
        )
      )
        commands.push(file)
    }
    expect(commands.sort()).toEqual([
      // `tar` of the cutover export and import.
      "cutover/transfer.ts",
      // `git archive` of the checkout tarball of an index run (ADR-081).
      "domain/indexSandbox/checkoutTarball.ts",
      // `tar` of the runner of an index run: the checkout in, the shards out.
      "domain/indexSandbox/runner.ts",
      // `zoekt` loads each shard of an index run before the broker serves it.
      "domain/indexSandbox/shardLoadCheck.ts",
      // The jobs of an index run in its isolated sandbox, with no wrapper
      // (ADR-081, decision 2): only on the start path of the runner.
      "domain/indexSandbox/taskJobs.ts",
      // `chmod` and `du` on the indexer cache.
      "domain/indexing/indexerCache.ts",
      // git of the broker, on the shared clone and the checkouts.
      "domain/indexing/phases.ts",
      // `flock` holds the lock of a checkout.
      "domain/repositories/checkoutLock.ts",
      "domain/repositories/sharedCloneConfig.ts",
      "domain/repositories/worktrees.ts",
      // The checkout-sandbox wrapper, and its `reap` and `self-test`.
      "domain/sandbox/checkoutSandbox.ts",
      // The tree walks of the wrapper: `chown-tree`, `recover`, `remove-tree`.
      "domain/sandbox/ownership.ts",
      // The short `flock` that takes the volume lock of the sandbox.
      "domain/sandbox/volumeLock.ts",
      // Each git network command: the clone, a fetch and `ls-remote`.
      "utils/git.ts",
    ])
  })

  // ADR-079: each job of codesearch starts in the checkout sandbox. Only a
  // test sets the start path (`useSandboxRunner`) or imports the stand-in,
  // and the runner of an index run in its isolated sandbox (ADR-081).
  // The backend test `codesearch-sandbox-policy.test.ts` checks the backend
  // side.
  it("lets no production file but the index runner change the start path of the jobs", async () => {
    const src = join(import.meta.dirname, "..")
    const found: string[] = []
    for (const file of await readdir(src, { recursive: true })) {
      if (!/\.ts$/.test(file)) continue
      const text = await readFile(join(src, file), "utf8")
      const test = /\.test\.ts$/.test(file) || file.startsWith(`test${"/"}`)
      // A test helper can set the start path when it loads: no production
      // file imports one, statically, dynamically or for its side effects.
      if (!test && /["'](?:\.\.?\/)+test\//.test(text))
        found.push(`${file} imports`)
      // Outside the tests, only the runner of an index run in its isolated
      // sandbox (ADR-081) sets the start path, and only it starts a job with
      // no wrapper. `runTaskJob` refuses root.
      const runner = file === join("domain", "indexSandbox", "runner.ts")
      if (!test && !runner && /(?<!function )\buseSandboxRunner\(/.test(text))
        found.push(`${file} sets`)
      if (!test && !runner && /(?<!function )\brunTaskJob\(/.test(text))
        found.push(`${file} starts a job with no wrapper`)
    }
    expect(found).toEqual([])
  })
})

describe("withoutDataPaths", () => {
  it("replaces each path in the data volume and keeps the other text", () => {
    const checkout = join(REPO_CACHE_DIR, "org_a", "repo_b", "checkouts", "x")
    const text = [
      `ENOENT: no such file or directory, scandir '${checkout}'`,
      `index ${join(ZOEKT_INDEX_DIR, ".build", "repo_b")} failed;`,
      `lock ${join(DATA_VOLUME_DIR, ".codesearch-lock")}`,
      `${DATA_VOLUME_DIR}-other stays, /usr/bin/git stays`,
    ].join("\n")
    expect(withoutDataPaths(text)).toBe(
      [
        "ENOENT: no such file or directory, scandir '<data>'",
        "index <data> failed;",
        "lock <data>",
        `${DATA_VOLUME_DIR}-other stays, /usr/bin/git stays`,
      ].join("\n"),
    )
  })
})
