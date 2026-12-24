import { spawnSync } from "node:child_process"
import { mkdir, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import {
  runInCheckoutSandbox,
  SandboxStoppingError,
  startUnderVolumeLock,
  stopSandbox,
} from "./checkoutSandbox.js"

// The stop is once for each process, so this test has a file of its own.
// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop-walk")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // chown to a job uid: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
// The stop refuses new root helpers. Each file here is root's again, so a
// plain removal works.
afterAll(() => rm(repoCache, { recursive: true, force: true }))

/** The pids of the `checkout-sandbox chown-tree` walks that this file started. */
async function walks(): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const argv = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(
      () => "",
    )
    // Only a child of this test file: the lane runs other files in parallel.
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    if (argv.split("\0").includes("chown-tree") && parent === process.pid)
      pids.push(Number(entry))
  }
  return pids
}

// A SIGTERM can come while the broker gives the files of a job to its uid.
// The stop waits for that walk and for the walk back to root, so no walk of
// this task changes the volume after its lock goes (ADR-079, decision 2).
it("waits for the ownership walks of a job before the stop ends, and starts no wrapper", async () => {
  await startUnderVolumeLock(async () => {})
  const folder = join(repoCache, "org_stop", "jobs", "1")
  await mkdir(folder, { recursive: true })
  // A tree large enough that its walk takes a while.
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
  const job = runInCheckoutSandbox({
    kind: "zoekt",
    orgId: "org_stop",
    scopeGid: 2_000_901,
    read: [],
    write: [folder],
    cwd: folder,
    env: {},
    argv: ["touch", "started"],
  })
  job.catch(() => {})
  await vi.waitFor(async () => expect(await walks()).not.toEqual([]), {
    interval: 5,
  })

  await stopSandbox()

  expect(await walks()).toEqual([])
  await expect(job).rejects.toThrow(SandboxStoppingError)
  // The walk back to root ended, and the job never ran.
  const notRoot = spawnSync(
    "find",
    [folder, "!", "-uid", "0", "-print", "-quit"],
    {
      encoding: "utf8",
    },
  )
  expect(notRoot.stdout).toBe("")
  expect(spawnSync("test", ["-e", join(folder, "started")]).status).toBe(1)
})
