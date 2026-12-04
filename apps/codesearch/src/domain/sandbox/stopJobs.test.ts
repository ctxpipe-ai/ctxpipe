import { spawn } from "node:child_process"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { processesOf } from "../../test/processes.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { endJobsBeforeExit, startUnderVolumeLock } from "./checkoutSandbox.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

beforeAll(() => {
  // Processes of a job uid: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(() => removeJobTree(repoCache))

// A deploy can start the new task while the old one stops. The volume lock
// of the old codesearch guards the files of its jobs until it exits, so it
// ends each job process before it exits (ADR-079, decision 2).
it("ends each job process before codesearch exits, while it holds the volume lock", async () => {
  await startUnderVolumeLock(async () => {})
  const uid = 170_060
  const release = await holdVolumeLock()
  try {
    // A job process that ignores SIGTERM, as a job can.
    const job = spawn(
      "setpriv",
      [
        `--reuid=${uid}`,
        `--regid=${uid}`,
        "--clear-groups",
        "setsid",
        "sh",
        "-c",
        "trap '' TERM; while :; do sleep 1; done",
      ],
      { detached: true, stdio: "ignore" },
    )
    job.unref()
    await vi.waitFor(async () => expect(await processesOf(uid)).not.toEqual([]))

    await endJobsBeforeExit()

    expect(await processesOf(uid)).toEqual([])
  } finally {
    await release()
  }
})
