import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { repoCheckoutPath } from "../repositories/paths.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { runStructuralSearch } from "./structuralSearch.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-search")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

const checkoutPath = repoCheckoutPath("org_search", "repo_search", "main")

beforeAll(async () => {
  // The real checkout sandbox: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
  await mkdir(join(checkoutPath, "sub"), { recursive: true })
  await writeFile(join(checkoutPath, "a.py"), "print(1)\n")
  await writeFile(join(checkoutPath, "sub", "b.py"), "print(2)\n")
})
afterAll(() => removeJobTrees([repoCache]))

// The job gets an empty env, finds ast-grep on the PATH of the image, reads
// its rules and paths files, and writes its matches in its job folder.
it.each([
  { name: "with a language", lang: "python", paths: ["."] },
  { name: "with the pattern checks", lang: undefined, paths: ["."] },
  { name: "with a path filter", lang: "python", paths: ["sub"] },
])("runs a structural search in the checkout sandbox $name", async (search) => {
  const matches = await runStructuralSearch({
    orgId: "org_search",
    repoId: "repo_search",
    checkoutPath,
    pattern: "print($A)",
    lang: search.lang,
    paths: search.paths.map((path) => join(checkoutPath, path)),
    limit: 100,
  })

  expect(
    // The paths are relative to the checkout.
    matches.map((match) => String(match.file)).sort(),
  ).toEqual(search.paths[0] === "sub" ? ["sub/b.py"] : ["a.py", "sub/b.py"])
})
