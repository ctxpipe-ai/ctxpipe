import { spawn, spawnSync } from "node:child_process"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { processesOf } from "../../test/processes.js"
import {
  runInCheckoutSandbox,
  SandboxStoppingError,
  startUnderVolumeLock,
  stopSandbox,
} from "./checkoutSandbox.js"
import { JOB_UID_PARTS } from "./jobUidPool.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads.
const { repoCache, lockPath } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-stop")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  const { VOLUME_LOCK_PATH } = await import("../../config/paths.js")
  return { repoCache, lockPath: VOLUME_LOCK_PATH }
})

beforeAll(() => {
  // Processes of a job uid: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
// The stop refuses new root helpers. Each file here is root's again, so a
// plain removal works.
afterAll(() => rm(repoCache, { recursive: true, force: true }))

// A deploy can start the new task while the old one stops. The old
// codesearch holds the volume lock until it exits, so the new task waits for
// it. Before it exits, it stops each job (ADR-079, decision 2).
it("ends each job before codesearch exits, starts no new job, and keeps the volume lock", async () => {
  // codesearch takes the lock at its start, and holds it.
  await startUnderVolumeLock(async () => {})
  const folder = join(repoCache, "org_stop", "jobs", "1")
  await mkdir(folder, { recursive: true })
  const job = (argv: string[]) =>
    runInCheckoutSandbox({
      kind: "zoekt",
      orgId: "org_stop",
      scopeGid: 2_000_900,
      read: [],
      write: [folder],
      cwd: folder,
      env: {},
      argv,
    })
  // A job that ignores SIGTERM, in its wrapper.
  const running = job(["sh", "-c", "trap '' TERM; while :; do sleep 1; done"])
  running.catch(() => {})
  const jobUid = JOB_UID_PARTS.zoekt.first
  await vi.waitFor(async () =>
    expect(await processesOf(jobUid)).not.toEqual([]),
  )
  // A process of a job uid that outlived its wrapper.
  const leftUid = 170_070
  spawn(
    "setpriv",
    [
      `--reuid=${leftUid}`,
      `--regid=${leftUid}`,
      "--clear-groups",
      "setsid",
      "sh",
      "-c",
      "trap '' TERM; while :; do sleep 1; done",
    ],
    { detached: true, stdio: "ignore" },
  ).unref()
  await vi.waitFor(async () =>
    expect(await processesOf(leftUid)).not.toEqual([]),
  )

  await stopSandbox()

  expect(await processesOf(jobUid)).toEqual([])
  expect(await processesOf(leftUid)).toEqual([])
  await expect(job(["true"])).rejects.toThrow(SandboxStoppingError)
  // The lock stays held until the process exits.
  expect(
    spawnSync("flock", ["--nonblock", "--exclusive", lockPath, "true"]).status,
  ).toBe(1)
})
