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

const scope = { orgId: "org_argvguard", repoId: "repo_argvguard" }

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

  it.each([
    ["the org id", `x-${scope.orgId}`],
    ["the repository id", `refs/${scope.repoId}`],
  ])("refuses %s of the scope", (_, part) => {
    expect(() => assertBrokerArgv(["tool", part], scope)).toThrow(/tenant id/)
  })

  it("accepts a relative path, a data folder itself, and a commit", () => {
    expect(() =>
      assertBrokerArgv(
        ["git", "-C", REPO_CACHE_DIR, "../../jobs/x", "4b825dc6"],
        scope,
      ),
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
})
