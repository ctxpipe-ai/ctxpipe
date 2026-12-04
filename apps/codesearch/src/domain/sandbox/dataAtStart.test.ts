import { chown, lstat, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { startUnderVolumeLock } from "./checkoutSandbox.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-start")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // chown to a job uid, and no DAC_OVERRIDE: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(() => removeJobTree(repoCache))

// A crash leaves files of a job uid. Root has no DAC_OVERRIDE, so the start
// removals can remove them only after the recovery gave them back to root.
it("runs the start removals after each file of a job uid is root's again", async () => {
  const jobDir = join(repoCache, "org_start", "jobs", "1")
  // The fixture holds the volume lock: in production, no recovery runs while
  // a job writes. The recovery of another test file then waits for it.
  const release = await holdVolumeLock()
  await mkdir(jobDir, { recursive: true, mode: 0o700 })
  await writeFile(join(jobDir, "left"), "x")
  await chown(join(jobDir, "left"), 170_000, 170_000)
  await chown(jobDir, 170_000, 170_000)
  await release()

  const owners: number[] = []
  await startUnderVolumeLock(async () => {
    owners.push(Number((await lstat(jobDir)).uid))
    owners.push(Number((await lstat(join(jobDir, "left"))).uid))
    await rm(jobDir, { recursive: true })
  })

  expect(owners).toEqual([0, 0])
})
