import { spawnSync } from "node:child_process"
import { mkdir, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { startUnderVolumeLock, stopSandbox } from "./checkoutSandbox.js"

// The stop is once for each process, so this test has a file of its own.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop-lock-wait")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // The volume lock and the root helpers: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
// The stop refuses new root helpers: give the files of the job uid back to
// root (CHOWN), then remove them.
afterAll(async () => {
  spawnSync("chown", ["-R", "0:0", repoCache])
  await rm(repoCache, { recursive: true, force: true })
})

/** The `checkout-sandbox` reaps and recoveries that this file started. */
async function rootHelpers(): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const argv = (
      await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "")
    ).split("\0")
    // Only a child of this test file: the lane runs other files in parallel.
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    const helper = argv.find((arg) => arg === "reap-all" || arg === "recover")
    if (helper && parent === process.pid) found.push(helper)
  }
  return found
}

// A SIGTERM can come while codesearch waits for the volume lock. Then the
// stop ends at once, and when the lock comes before the exit, no recovery
// starts: the exit frees the lock (ADR-079, decision 2).
it("starts no root helper when the lock comes after a stop during the wait for it", async () => {
  const release = await holdVolumeLock()
  // Files of a job uid, as a crash leaves them: a tree large enough that a
  // recovery of it takes a while, so a recovery would show here.
  const folder = join(repoCache, "f".repeat(64), "jobs", "1")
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
  expect(spawnSync("chown", ["-R", "170004:170004", folder]).status).toBe(0)
  let stepsBegan = false
  const start = startUnderVolumeLock(async () => {
    stepsBegan = true
  })
  start.catch(() => {})

  await stopSandbox()
  await release()

  // The lock comes to the start in this window, or to another test file.
  const seen = new Set<string>()
  const until = Date.now() + 3_000
  while (Date.now() < until)
    for (const helper of await rootHelpers()) seen.add(helper)
  expect([...seen]).toEqual([])
  expect(stepsBegan).toBe(false)
})
