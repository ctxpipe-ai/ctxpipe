import { rm, writeFile } from "node:fs/promises"

import { initLogger } from "evlog"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { startUnderVolumeLock, stopSandbox } from "./checkoutSandbox.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const entry = `/dev/shm/scratch-blocked-${process.pid}`
const emitted: Array<Record<string, unknown>> = []

beforeAll(() => {
  // /dev/shm of the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
  initLogger({
    env: { service: "codesearch-test", environment: "test" },
    pretty: false,
    silent: true,
    drain: (ctx) => {
      emitted.push(ctx.event as Record<string, unknown>)
    },
  })
})
afterAll(() => rm(entry, { force: true }))

// An entry of root in /dev/shm stays at each reap (only the entries of a job
// uid go), and it stops each scratch job. codesearch says so, with the path
// and the owner. The entry is made only while this process holds the volume
// lock (after the start), so no job of another test file sees it.
it("warns with the path and the owner of an entry that blocks scratch jobs", async () => {
  await startUnderVolumeLock(() => writeFile(entry, "root"))
  await stopSandbox()

  expect(
    emitted.filter(
      (event) => event.step === "codesearch.sandbox.scratch_blocked",
    ),
  ).toEqual([
    expect.objectContaining({
      level: "warn",
      message: `checkout sandbox: /dev/shm holds ${entry} of uid 0, so no scratch job starts until it is removed`,
    }),
  ])
})
