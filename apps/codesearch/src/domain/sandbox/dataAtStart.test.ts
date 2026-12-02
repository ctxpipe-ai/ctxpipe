import { spawnSync } from "node:child_process"
import { chown, lstat, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { removeIndexerJobDirs } from "../indexing/indexerCache.js"
import { startUnderVolumeLock } from "./checkoutSandbox.js"
import { giveToJob } from "./ownership.js"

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

// A job can make a tree deeper than PATH_MAX. A walk or a removal by path
// fails on it, so codesearch would exit at each start, for each organization.
it("recovers and removes a tree deeper than PATH_MAX that a job left, so the next start does not fail", async () => {
  // The job folder in the scope folder of a repository (64 hex digits).
  const jobDir = join(repoCache, "d".repeat(64), "jobs", "2")
  const release = await holdVolumeLock()
  await mkdir(jobDir, { recursive: true })
  const made = spawnSync(
    "python3",
    [
      "-c",
      // chdir by name: a full path fails above PATH_MAX.
      `import os, sys\nos.chdir(sys.argv[1])\nfor _ in range(1400):\n    os.mkdir("ddd", 0o700)\n    os.chdir("ddd")\nopen("f", "w").write("x")`,
      jobDir,
    ],
    { encoding: "utf8" },
  )
  expect({ status: made.status, stderr: made.stderr }).toEqual({
    status: 0,
    stderr: "",
  })
  // The files of a job uid, as a crash leaves them.
  await giveToJob([jobDir], 170_001)
  await release()

  await startUnderVolumeLock(() => removeIndexerJobDirs())
  await startUnderVolumeLock(() => removeIndexerJobDirs())

  expect(spawnSync("test", ["-e", jobDir]).status).toBe(1)
})
