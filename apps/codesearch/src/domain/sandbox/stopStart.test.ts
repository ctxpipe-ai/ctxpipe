import { spawnSync } from "node:child_process"
import { mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { startUnderVolumeLock, stopSandbox } from "./checkoutSandbox.js"
import { removeJobTrees } from "./ownership.js"

// The stop is once for each process, so this test has a file of its own.
// The image lane runs test files in parallel, and the data volume lock lets
// one of them hold the volume at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop-start")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // The volume lock and the root helpers: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(() => removeJobTrees([repoCache]))

/** The pids of the `checkout-sandbox remove-tree` runs that run now. */
async function removals(): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const argv = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(
      () => "",
    )
    if (argv.split("\0").includes("remove-tree")) pids.push(Number(entry))
  }
  return pids
}

// A SIGTERM can come during the start steps, which run root helpers on the
// volume under the lock. The stop waits for them, so no removal of this task
// changes the volume after its lock goes (ADR-079, decision 2).
it("waits for the root helpers of the start steps before the stop ends", async () => {
  const folder = join(repoCache, "left")
  await mkdir(folder, { recursive: true })
  // A tree large enough that its removal takes a while.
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
  const start = startUnderVolumeLock(() => removeJobTrees([folder]))
  start.catch(() => {})
  // The start can wait for the volume lock of another test file first.
  await vi.waitFor(async () => expect(await removals()).not.toEqual([]), {
    interval: 5,
    timeout: 100_000,
  })

  await stopSandbox()

  expect(await removals()).toEqual([])
  expect(spawnSync("test", ["-e", folder]).status).toBe(1)
})
