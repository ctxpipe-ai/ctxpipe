import { spawnSync } from "node:child_process"
import { mkdir, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import {
  SandboxStoppingError,
  startUnderVolumeLock,
  stopSandbox,
} from "./checkoutSandbox.js"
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
// The stop refuses new root helpers. Each file here is root's again, so a
// plain removal works.
afterAll(() => rm(repoCache, { recursive: true, force: true }))

/** The pids of the `checkout-sandbox remove-tree` runs that this file started. */
async function removals(): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const argv = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(
      () => "",
    )
    // Only a child of this test file: the lane runs other files in parallel.
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    if (argv.split("\0").includes("remove-tree") && parent === process.pid)
      pids.push(Number(entry))
  }
  return pids
}

/** A folder with a tree large enough that its removal takes a while. */
async function largeTree(name: string): Promise<string> {
  const folder = join(repoCache, name)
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
  return folder
}

// A SIGTERM can come while a root helper changes the volume: a start step,
// or the removal of a job folder after its job. The stop waits for each, and
// no new one starts, so no removal of this task changes the volume after its
// lock goes (ADR-079, decision 2). The next start removes a folder that a
// refused removal left.
it("waits for the root helpers that run, and starts no new one, before the stop ends", async () => {
  // The start steps hold the lock; the removal of a job folder runs after.
  const start = startUnderVolumeLock(async () => {})
  // The start can wait for the volume lock of another test file first.
  await start
  const folder = await largeTree("left")
  const removal = removeJobTrees([folder])
  removal.catch(() => {})
  await vi.waitFor(async () => expect(await removals()).not.toEqual([]), {
    interval: 5,
    timeout: 100_000,
  })

  await stopSandbox()

  expect(await removals()).toEqual([])
  await expect(removal).resolves.toBeUndefined()
  expect(spawnSync("test", ["-e", folder]).status).toBe(1)
  const kept = join(repoCache, "kept")
  await mkdir(kept)
  await expect(removeJobTrees([kept])).rejects.toThrow(SandboxStoppingError)
  expect(spawnSync("test", ["-d", kept]).status).toBe(0)
})
