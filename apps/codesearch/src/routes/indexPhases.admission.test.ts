import { OpenAPIHono } from "@hono/zod-openapi"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { AppEnv } from "../app/env.js"
import { resetIndexPipelineAdmissionForTests } from "../domain/indexing/indexPipelineAdmission.js"

const phaseCloneCheckoutMock = vi.hoisted(() => vi.fn())
const phaseZoektMock = vi.hoisted(() => vi.fn())
const phaseMergeScipMock = vi.hoisted(() => vi.fn())
const phaseMarkCheckoutIndexedMock = vi.hoisted(() => vi.fn())
const getAccessibleRepositoryMock = vi.hoisted(() => vi.fn())
const getIndexableRepositoryMock = vi.hoisted(() => vi.fn())

vi.mock("../domain/indexing/phases.js", async () => {
  const actual = await vi.importActual<
    typeof import("../domain/indexing/phases.js")
  >("../domain/indexing/phases.js")
  return {
    ...actual,
    phaseCloneCheckout: phaseCloneCheckoutMock,
    phaseZoekt: phaseZoektMock,
    phaseMergeScip: phaseMergeScipMock,
    phaseMarkCheckoutIndexed: phaseMarkCheckoutIndexedMock,
  }
})

vi.mock("../domain/repositories/service.js", () => ({
  getAccessibleRepository: getAccessibleRepositoryMock,
  getIndexableRepository: getIndexableRepositoryMock,
}))

vi.mock("../observability/logger.js", () => ({
  createLogger: () => ({}),
  withLogger: (_logger: unknown, fn: () => unknown) => fn(),
  getLogger: () => ({ set: vi.fn(), info: vi.fn() }),
  flushWorkflowLog: vi.fn(),
}))

import { resetDetachedRunsForTests } from "./detachedRuns.js"
import { registerIndexPhaseRoutes } from "./indexPhases.js"

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function repo(id: string) {
  return {
    id,
    orgId: "org_mock123",
    name: `acme/${id}`,
    gitUrl: `https://github.com/acme/${id}.git`,
    zoektRepoId: 1,
  }
}

function createTestApp() {
  const app = new OpenAPIHono<AppEnv>()
  app.use("*", async (c, next) => {
    c.set("db", {} as AppEnv["Variables"]["db"])
    c.set("env", { NODE_ENV: "test", PORT: 3001 } as AppEnv["Variables"]["env"])
    // The index token of the backend: one for each repository.
    c.set("auth", {
      sub: `repo-index:${c.req.path.split("/")[1]}`,
      orgId: "org_mock123",
      principal: "service",
    } as AppEnv["Variables"]["auth"])
    await next()
  })
  registerIndexPhaseRoutes(app)
  return app
}

async function postClone(
  app: ReturnType<typeof createTestApp>,
  repoId: string,
) {
  return app.request(`/${repoId}/index/clone-checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  })
}

/** The clone POST of a backend that reads the clone back. */
async function postCloneAsync(
  app: ReturnType<typeof createTestApp>,
  repoId: string,
) {
  return app.request(`/${repoId}/index/clone-checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "respond-async" },
    body: JSON.stringify({ targetHash: "a".repeat(40) }),
  })
}

async function readClone(
  app: ReturnType<typeof createTestApp>,
  repoId: string,
) {
  const response = await app.request(
    `/${repoId}/index/clone-checkout?targetHash=${"a".repeat(40)}`,
  )
  return response.json()
}

async function postMerge(
  app: ReturnType<typeof createTestApp>,
  repoId: string,
) {
  return app.request(`/${repoId}/index/merge-scip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ detectedLanguages: ["go"] }),
  })
}

describe("index phase pipeline admission", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    resetIndexPipelineAdmissionForTests()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    resetIndexPipelineAdmissionForTests()
    resetDetachedRunsForTests()
    getAccessibleRepositoryMock.mockImplementation(
      async (_db, repoId: string) => repo(repoId),
    )
    getIndexableRepositoryMock.mockImplementation(async (_db, repoId: string) =>
      repo(repoId),
    )
    phaseCloneCheckoutMock.mockResolvedValue({
      targetHash: "abc",
      ingestMode: "full",
      changedPaths: [],
      deletedPaths: [],
      renames: [],
    })
    phaseZoektMock.mockResolvedValue(undefined)
    phaseMergeScipMock.mockResolvedValue({ shardCount: 1 })
    phaseMarkCheckoutIndexedMock.mockResolvedValue(undefined)
  })

  it("returns 429 when another repo holds the pipeline cap", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    const hold = deferred()
    phaseCloneCheckoutMock.mockImplementation(async () => {
      await hold.promise
      return {
        targetHash: "abc",
        ingestMode: "full",
        changedPaths: [],
        deletedPaths: [],
        renames: [],
      }
    })
    const app = createTestApp()
    const first = postClone(app, "repo_aaaaaa")
    await vi.waitFor(() => expect(phaseCloneCheckoutMock).toHaveBeenCalled())

    const second = await postClone(app, "repo_bbbbbb")
    expect(second.status).toBe(429)
    await expect(second.json()).resolves.toEqual({
      error: "Index pipeline capacity exceeded",
    })

    hold.resolve()
    expect((await first).status).toBe(200)
  })

  it("keeps the pipeline reserved after a successful clone until merge-scip", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    const app = createTestApp()
    expect((await postClone(app, "repo_aaaaaa")).status).toBe(200)

    const blocked = await postClone(app, "repo_bbbbbb")
    expect(blocked.status).toBe(429)

    expect((await postMerge(app, "repo_aaaaaa")).status).toBe(200)

    expect((await postClone(app, "repo_bbbbbb")).status).toBe(200)
  })

  it("drops the reservation when clone-checkout fails so another repo can start", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    phaseCloneCheckoutMock.mockRejectedValueOnce(new Error("clone failed"))
    const app = createTestApp()
    expect((await postClone(app, "repo_aaaaaa")).status).toBe(500)
    expect((await postClone(app, "repo_bbbbbb")).status).toBe(200)
  })

  it("keeps the reservation after a non-fatal zoekt failure until merge-scip", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    phaseZoektMock.mockRejectedValue(new Error("zoekt failed"))
    const app = createTestApp()
    expect((await postClone(app, "repo_aaaaaa")).status).toBe(200)
    expect(
      (
        await app.request("/repo_aaaaaa/index/zoekt", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Prefer: "respond-async",
          },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(202)
    await vi.waitFor(async () => {
      const status = await app.request("/repo_aaaaaa/index/zoekt")
      expect(await status.json()).toMatchObject({ status: "failed" })
    })
    expect((await postClone(app, "repo_bbbbbb")).status).toBe(429)
    expect((await postMerge(app, "repo_aaaaaa")).status).toBe(200)
    expect((await postClone(app, "repo_bbbbbb")).status).toBe(200)
  })

  // A clone of a large repository takes minutes, and its caller can go away
  // (CTX-1985): the clone must then stop and free the slot.
  describe("a clone that the backend reads back", () => {
    /** A clone that runs until its signal aborts; the last signal. */
    function cloneUntilStopped(): { signal?: AbortSignal } {
      const seen: { signal?: AbortSignal } = {}
      phaseCloneCheckoutMock.mockImplementation(
        (_ctx: unknown, _request: unknown, signal: AbortSignal) =>
          new Promise((_resolve, reject) => {
            seen.signal = signal
            signal.addEventListener("abort", () => reject(signal.reason))
          }),
      )
      return seen
    }

    it("gives the result of the clone to the read of its target", async () => {
      const app = createTestApp()
      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      await vi.waitFor(async () =>
        expect(await readClone(app, "repo_aaaaaa")).toEqual({
          status: "succeeded",
          checkout: {
            targetHash: "abc",
            ingestMode: "full",
            changedPaths: [],
            deletedPaths: [],
            renames: [],
          },
        }),
      )
      // Another target of the same checkout is another clone.
      const other = await app.request(
        `/repo_aaaaaa/index/clone-checkout?targetHash=${"b".repeat(40)}`,
      )
      expect(other.status).toBe(404)
    })

    it("stops a clone that no caller reads, and frees the slot for another repository", async () => {
      vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
      vi.useFakeTimers()
      const clone = cloneUntilStopped()
      const app = createTestApp()
      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      await vi.waitFor(() => expect(clone.signal).toBeDefined())
      expect((await postCloneAsync(app, "repo_bbbbbb")).status).toBe(429)

      await vi.advanceTimersByTimeAsync(65_000)

      expect(clone.signal?.aborted).toBe(true)
      // The stopped clone has no caller: it leaves its key.
      expect(await readClone(app, "repo_aaaaaa")).toEqual({
        error: "Clone has not been started",
      })
      expect((await postCloneAsync(app, "repo_bbbbbb")).status).toBe(202)
    })

    it("starts a new clone for the POST that comes after a stop", async () => {
      vi.useFakeTimers()
      const clone = cloneUntilStopped()
      const app = createTestApp()
      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      await vi.waitFor(() => expect(clone.signal).toBeDefined())
      await vi.advanceTimersByTimeAsync(65_000)
      const stopped = clone.signal

      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      await vi.waitFor(() => expect(clone.signal).not.toBe(stopped))
      expect(clone.signal?.aborted).toBe(false)
      expect(phaseCloneCheckoutMock).toHaveBeenCalledTimes(2)
      expect(await readClone(app, "repo_aaaaaa")).toEqual({ status: "running" })
    })

    it("does not stop a clone that its caller reads, and a POST of the same clone joins it", async () => {
      vi.useFakeTimers()
      const clone = cloneUntilStopped()
      const app = createTestApp()
      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      await vi.waitFor(() => expect(clone.signal).toBeDefined())
      for (let second = 0; second < 180; second += 30) {
        await vi.advanceTimersByTimeAsync(30_000)
        expect(await readClone(app, "repo_aaaaaa")).toEqual({
          status: "running",
        })
      }
      expect(clone.signal?.aborted).toBe(false)
      // The retry of a backend that lost its read takes the clone over.
      expect((await postCloneAsync(app, "repo_aaaaaa")).status).toBe(202)
      expect(phaseCloneCheckoutMock).toHaveBeenCalledTimes(1)
    })
  })

  // The merge and the upload of a large index can pass the 10 s after which
  // Bun closes a request (CTX-2068).
  it("accepts a merge that the backend reads back, and then frees the slot", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    const app = createTestApp()
    expect((await postClone(app, "repo_aaaaaa")).status).toBe(200)
    const merge = await app.request("/repo_aaaaaa/index/merge-scip", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "respond-async" },
      body: JSON.stringify({ detectedLanguages: ["go"] }),
    })
    expect(merge.status).toBe(202)
    await vi.waitFor(async () => {
      const read = await app.request("/repo_aaaaaa/index/merge-scip")
      expect(await read.json()).toEqual({ status: "succeeded", shardCount: 1 })
    })
    expect(phaseMarkCheckoutIndexedMock).toHaveBeenCalledTimes(1)
    // The merge ends the pipeline of the repository, as its 200 does.
    expect((await postClone(app, "repo_bbbbbb")).status).toBe(200)
  })

  it("drops the reservation when merge-scip throws unexpectedly", async () => {
    vi.stubEnv("CODESEARCH_INDEX_PIPELINE_CONCURRENCY", "1")
    const app = createTestApp()
    expect((await postClone(app, "repo_aaaaaa")).status).toBe(200)
    getAccessibleRepositoryMock.mockRejectedValueOnce(new Error("db exploded"))
    expect((await postMerge(app, "repo_aaaaaa")).status).toBeGreaterThanOrEqual(
      500,
    )
    expect((await postClone(app, "repo_bbbbbb")).status).toBe(200)
  })
})
