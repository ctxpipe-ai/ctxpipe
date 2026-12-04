import { spawnSync } from "node:child_process"
import { mkdir, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { startUnderVolumeLock, stopSandbox } from "./checkoutSandbox.js"
import { giveToJob } from "./ownership.js"

// The stop is once for each process, so this test has a file of its own.
// The image lane runs test files in parallel, and the data volume lock lets
// one of them hold the volume at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop-recovery")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // chown to a job uid and the volume lock: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
// The recovery gave each file back to root, so a plain removal works.
afterAll(() => rm(repoCache, { recursive: true, force: true }))

/** The pids of the `checkout-sandbox recover` runs that this file started. */
async function recoveries(): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const argv = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(
      () => "",
    )
    // Only a child of this test file: the lane runs other files in parallel.
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    if (argv.split("\0").includes("recover") && parent === process.pid)
      pids.push(Number(entry))
  }
  return pids
}

// A SIGTERM can come during the recovery at the first lock. The stop waits
// for it, and then no start step begins: a start removal could otherwise run
// after the lock goes (ADR-079, decision 2).
it("waits for the recovery, and begins no start step, when the stop comes during the recovery", async () => {
  // Files of a job uid, as a crash leaves them: a tree large enough that its
  // recovery takes a while.
  const folder = join(repoCache, "e".repeat(64), "jobs", "1")
  const release = await holdVolumeLock()
  await mkdir(folder, { recursive: true })
  const made = spawnSync(
    "python3",
    [
      "-c",
      "import os, sys\nfor d in range(300):\n    p = os.path.join(sys.argv[1], str(d))\n    os.mkdir(p)\n    for f in range(1000):\n        open(os.path.join(p, str(f)), 'w').close()",
      folder,
    ],
    { encoding: "utf8" },
  )
  expect({ status: made.status, stderr: made.stderr }).toEqual({
    status: 0,
    stderr: "",
  })
  await giveToJob([folder], 170_002)
  await release()
  let stepsBegan = false
  const start = startUnderVolumeLock(async () => {
    stepsBegan = true
  })
  start.catch(() => {})
  // The start can wait for the volume lock of another test file first.
  await vi.waitFor(async () => expect(await recoveries()).not.toEqual([]), {
    interval: 5,
    timeout: 100_000,
  })

  await stopSandbox()
  await new Promise((resolve) => setTimeout(resolve, 500))

  expect(await recoveries()).toEqual([])
  expect(stepsBegan).toBe(false)
  const notRoot = spawnSync(
    "find",
    [folder, "!", "-uid", "0", "-print", "-quit"],
    { encoding: "utf8" },
  )
  expect(notRoot.stdout).toBe("")
})
