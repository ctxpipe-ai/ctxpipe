import { spawn, spawnSync } from "node:child_process"
import { chown, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { processesOf } from "../../test/processes.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { startUnderVolumeLock } from "./checkoutSandbox.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-reap")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // Processes of a job uid, and no DAC_OVERRIDE: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(() => removeJobTree(repoCache))

// A crash of codesearch frees the volume lock, but a job process can still
// run. If the recovery walked the files first, the job could write a new file
// of its uid after the walk. The start ends each process of the job uid range
// first (ADR-079, decision 2).
it("ends a job that outlived a crash of codesearch before the recovery touches its files", async () => {
  const uid = 170_050
  const jobDir = join(repoCache, "org_reap", "repo_reap", "jobs", "1")
  // The job of the crashed codesearch: a new file each 10 ms. No recovery or
  // reap of another test file may touch its folder or end it before the start.
  const release = await holdVolumeLock()
  await mkdir(jobDir, { recursive: true, mode: 0o711 })
  await chown(jobDir, uid, uid)
  const survivor = spawn(
    "setpriv",
    [
      `--reuid=${uid}`,
      `--regid=${uid}`,
      "--clear-groups",
      "setsid",
      "sh",
      "-c",
      'i=0; while :; do : >"$1/f$i"; i=$((i+1)); sleep 0.01; done',
      "sh",
      jobDir,
    ],
    { detached: true, stdio: "ignore" },
  )
  survivor.unref()
  await sleep(100)
  expect(await processesOf(uid)).not.toEqual([])
  await release()

  const atStart = await startUnderVolumeLock(async () => processesOf(uid))
  await sleep(100)

  expect(atStart).toEqual([])
  expect(await processesOf(uid)).toEqual([])
  // One character for each entry of the job uid.
  const ofJob = spawnSync(
    "find",
    [
      jobDir,
      "(",
      "-uid",
      String(uid),
      "-o",
      "-gid",
      String(uid),
      ")",
      "-printf",
      ".",
    ],
    { encoding: "utf8" },
  ).stdout
  expect(ofJob).toBe("")
})
