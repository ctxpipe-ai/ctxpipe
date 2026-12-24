import { afterEach, describe, expect, it, vi } from "vitest"

import { getIndexerProcessConcurrency } from "./capacityEnv.js"
import {
  resetIndexerProcessSemaphoreForTests,
  withGitNetworkCommand,
  withIndexerProcessSlot,
  withScipIndexerSlot,
} from "./indexerProcessSemaphore.js"

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe("indexer process semaphore", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetIndexerProcessSemaphoreForTests()
  })

  it("limits concurrent spawns to CODESEARCH_INDEXER_CONCURRENCY", async () => {
    vi.stubEnv("CODESEARCH_INDEXER_CONCURRENCY", "1")
    expect(getIndexerProcessConcurrency()).toBe(1)

    let concurrent = 0
    let maxConcurrent = 0
    const first = deferred()
    const startedSecond = deferred()

    const a = withIndexerProcessSlot(async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await first.promise
      concurrent -= 1
    })

    const b = withIndexerProcessSlot(async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      startedSecond.resolve()
      concurrent -= 1
    })

    await Promise.resolve()
    expect(maxConcurrent).toBe(1)
    first.resolve()
    await Promise.all([a, b, startedSecond.promise])
    expect(maxConcurrent).toBe(1)
  })
})

describe("SCIP indexer slot", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetIndexerProcessSemaphoreForTests()
  })

  it("runs one SCIP indexer at a time and keeps a process slot for Zoekt", async () => {
    vi.stubEnv("CODESEARCH_INDEXER_CONCURRENCY", "2")
    const firstScip = deferred()
    const started: string[] = []

    const a = withScipIndexerSlot(async () => {
      started.push("scip-a")
      await firstScip.promise
    })
    const b = withScipIndexerSlot(async () => {
      started.push("scip-b")
    })
    await vi.waitFor(() => expect(started).toEqual(["scip-a"]))

    await withIndexerProcessSlot(async () => {
      started.push("zoekt")
    })
    expect(started).toEqual(["scip-a", "zoekt"])

    firstScip.resolve()
    await Promise.all([a, b])
    expect(started).toEqual(["scip-a", "zoekt", "scip-b"])
  })

  // ADR-079, decision 7: git gives the remote URL to its HTTPS helper in
  // argv, which each process can read. So no git network command runs while
  // a SCIP job (repository code) runs in the container, and the reverse.
  it("starts no git network command while a SCIP job runs, and no SCIP job while a network command runs", async () => {
    const started: string[] = []
    const scip = deferred()
    const fetch = deferred()

    const job = withScipIndexerSlot(async () => {
      started.push("scip")
      await scip.promise
      started.push("scip done")
    })
    const network = withGitNetworkCommand(async () => {
      started.push("fetch")
      await fetch.promise
      started.push("fetch done")
    })
    const nextJob = withScipIndexerSlot(async () => {
      started.push("next scip")
    })
    await Promise.resolve()
    expect(started).toEqual(["scip"])

    scip.resolve()
    await job
    await vi.waitFor(() => expect(started).toContain("fetch"))
    expect(started).toEqual(["scip", "scip done", "fetch"])

    fetch.resolve()
    await Promise.all([network, nextJob])
    expect(started).toEqual([
      "scip",
      "scip done",
      "fetch",
      "fetch done",
      "next scip",
    ])
  })

  it("runs git network commands beside each other, and a waiting SCIP job is not starved", async () => {
    const started: string[] = []
    const first = deferred()
    const a = withGitNetworkCommand(async () => {
      started.push("fetch a")
      await first.promise
    })
    const b = withGitNetworkCommand(async () => {
      started.push("fetch b")
    })
    await b
    expect(started).toEqual(["fetch a", "fetch b"])

    const job = withScipIndexerSlot(async () => {
      started.push("scip")
    })
    // A network command that comes after a waiting SCIP job waits behind it.
    const late = withGitNetworkCommand(async () => {
      started.push("fetch late")
    })
    await Promise.resolve()
    expect(started).toEqual(["fetch a", "fetch b"])

    first.resolve()
    await Promise.all([a, job, late])
    expect(started).toEqual(["fetch a", "fetch b", "scip", "fetch late"])
  })
})
