import { writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import * as observability from "../../observability/logger.js"
import { runDirect } from "../../test/directSandbox.js"
import { runScipIndexer as runScipIndexerIn } from "./scipIndexers.js"

// The indexers of these tests run directly, not in the checkout sandbox:
// the sandbox needs root in the codesearch image (scipIndexers.sandbox.test.ts).
const runScipIndexer = (input: Parameters<typeof runScipIndexerIn>[0]) =>
  runScipIndexerIn({ sandbox: runDirect, ...input })

// config/paths.js reads REPO_CACHE_DIR when it loads: the scope folders of
// these tests are in a temp root.
const { cacheRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "scip-cache-"))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("INDEXER_CACHE_DIR", join(root, "indexer-cache"))
  return { cacheRoot: root }
})
afterAll(() => rm(cacheRoot, { recursive: true, force: true }))

describe("SCIP indexer heartbeat", () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "heartbeat-test-"))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it("registers a heartbeat callback and emits ≥1 event when triggered", async () => {
    const logInfoSpy = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => undefined)

    const checkoutPath = join(tmpDir, "checkout")
    const shardPath = join(tmpDir, "debian.scip")
    await mkdir(checkoutPath)

    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve
    })

    // Capture the heartbeat setInterval callback so we can fire it manually
    // (avoids needing vi.useFakeTimers which conflicts with vi.stubGlobal("Bun")).
    const capturedIntervals: Array<{ fn: () => void; ms: number }> = []
    const realSetInterval = globalThis.setInterval.bind(globalThis)
    vi.stubGlobal("setInterval", (fn: () => void, ms: number) => {
      capturedIntervals.push({ fn, ms })
      return realSetInterval(fn, ms)
    })
    vi.stubGlobal("clearInterval", vi.fn())

    vi.stubGlobal("Bun", {
      spawn: vi.fn().mockImplementation((argv: string[]) => {
        writeFileSync(argv.at(-1) as string, "fake-scip-index")
        return {
          pid: 1234,
          exited,
          stdout: null,
          stderr: null,
          resourceUsage: () => ({
            maxRSS: 0,
            cpuTime: { user: 0n, system: 0n, total: 0n },
          }),
        }
      }),
    })

    // Start the indexer (does not await — subprocess never exits until resolveExit).
    const indexerPromise = runScipIndexer({
      orgId: "org_test",
      repoId: "repo_test",
      indexerId: "debian",
      checkoutPath,
      shardPath,
    })

    // Wait until the heartbeat interval has been registered (i.e. Bun.spawn was called
    // and the setInterval call inside runIndexerProcess has been reached).
    await vi.waitFor(() => {
      expect(capturedIntervals.some((i) => i.ms === 30_000)).toBe(true)
    })

    // Manually fire the heartbeat callback — simulates the child being alive for 30 s.
    const heartbeatEntry = capturedIntervals.find((i) => i.ms === 30_000)!
    heartbeatEntry.fn()

    const heartbeatCalls = (
      logInfoSpy.mock.calls as Array<[Record<string, unknown>]>
    ).filter(([e]) => e?.step === "codesearch.index.phase.heartbeat")

    expect(heartbeatCalls.length).toBeGreaterThanOrEqual(1)
    expect(heartbeatCalls[0]?.[0]).toMatchObject({
      step: "codesearch.index.phase.heartbeat",
      indexerId: "debian",
    })

    // Let the subprocess exit cleanly.
    resolveExit(0)
    await indexerPromise
  })

  it("clears the heartbeat interval once the subprocess exits", async () => {
    const checkoutPath = join(tmpDir, "checkout2")
    const shardPath = join(tmpDir, "debian2.scip")
    await mkdir(checkoutPath)

    const realClearInterval = globalThis.clearInterval.bind(globalThis)
    const clearIntervalSpy = vi.fn((id: ReturnType<typeof setInterval>) => {
      realClearInterval(id)
    })
    const registeredIds: Array<ReturnType<typeof setInterval>> = []
    const realSetInterval = globalThis.setInterval.bind(globalThis)

    vi.stubGlobal("setInterval", (fn: () => void, ms: number) => {
      const id = realSetInterval(fn, ms)
      registeredIds.push(id)
      return id
    })
    vi.stubGlobal("clearInterval", clearIntervalSpy)

    vi.stubGlobal("Bun", {
      spawn: vi.fn().mockImplementation((argv: string[]) => {
        writeFileSync(argv.at(-1) as string, "fake-scip-index")
        return {
          pid: 5678,
          exited: Promise.resolve(0),
          stdout: null,
          stderr: null,
          resourceUsage: () => ({
            maxRSS: 0,
            cpuTime: { user: 0n, system: 0n, total: 0n },
          }),
        }
      }),
    })

    await runScipIndexer({
      orgId: "org_test",
      repoId: "repo_test",
      indexerId: "debian",
      checkoutPath,
      shardPath,
    })

    // clearInterval must have been called for the heartbeat timer.
    expect(registeredIds).toHaveLength(1)
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clearIntervalSpy).toHaveBeenCalledWith(registeredIds[0])
  })
})
