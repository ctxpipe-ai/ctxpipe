import { OpenAPIHono } from "@hono/zod-openapi"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { AppEnv } from "../app/env.js"
import { resetIndexPipelineAdmissionForTests } from "../domain/indexing/indexPipelineAdmission.js"
import { CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY } from "../domain/indexing/memoryFitError.js"

const phaseZoektMock = vi.hoisted(() => vi.fn())
const getAccessibleRepositoryMock = vi.hoisted(() => vi.fn())
const getIndexableRepositoryMock = vi.hoisted(() => vi.fn())

vi.mock("../domain/indexing/phases.js", async () => {
  const actual = await vi.importActual<
    typeof import("../domain/indexing/phases.js")
  >("../domain/indexing/phases.js")
  return {
    ...actual,
    phaseZoekt: phaseZoektMock,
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

import { errorFromIndexerExit } from "../domain/indexing/memoryFitError.js"
import { resetDetachedRunsForTests } from "./detachedRuns.js"
import { registerIndexPhaseRoutes } from "./indexPhases.js"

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

describe("POST /{repoId}/index/zoekt", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetIndexPipelineAdmissionForTests()
    resetDetachedRunsForTests()
    getAccessibleRepositoryMock.mockResolvedValue({
      id: "repo_aaaaaa",
      orgId: "org_mock123",
      name: "acme/web",
      gitUrl: "https://github.com/acme/web.git",
    })
    getIndexableRepositoryMock.mockResolvedValue({
      id: "repo_aaaaaa",
      orgId: "org_mock123",
      name: "acme/web",
      gitUrl: "https://github.com/acme/web.git",
      zoektRepoId: 1,
    })
  })

  // An index run in a sandbox holds the time of each SCIP indexer too, so
  // the Zoekt phase answers 202 to a backend that asks for it, and the
  // backend reads it back (ADR-081).
  it("accepts the Zoekt phase and reports it on a follow-up read without starting a second index", async () => {
    let finish: (() => void) | undefined
    phaseZoektMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const app = createTestApp()
    const post = () =>
      app.request("/repo_aaaaaa/index/zoekt", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Prefer: "respond-async",
        },
        body: JSON.stringify({}),
      })

    const started = await post()
    expect(started.status).toBe(202)
    await expect(started.json()).resolves.toEqual({
      ok: true,
      status: "running",
    })
    expect(phaseZoektMock).toHaveBeenCalledTimes(1)

    expect((await post()).status).toBe(202)
    expect(phaseZoektMock).toHaveBeenCalledTimes(1)

    const running = await app.request("/repo_aaaaaa/index/zoekt")
    await expect(running.json()).resolves.toEqual({ status: "running" })

    if (!finish) throw new Error("phase did not start")
    finish()
    await vi.waitFor(async () => {
      const done = await app.request("/repo_aaaaaa/index/zoekt")
      expect(await done.json()).toEqual({ status: "succeeded" })
    })
  })

  it("reports 404 for a Zoekt phase that was not started", async () => {
    const app = createTestApp()
    expect((await app.request("/repo_aaaaaa/index/zoekt")).status).toBe(404)
  })

  it("returns the canonical memory-fit error when zoekt-index is SIGKILL'd", async () => {
    phaseZoektMock.mockRejectedValue(
      errorFromIndexerExit({
        exitCode: 137,
        stderr: "Killed",
        stdout: "",
        headline: "Command failed with exit code 137",
      }),
    )
    const app = createTestApp()
    const res = await app.request("/repo_aaaaaa/index/zoekt", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "respond-async" },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(202)
    await vi.waitFor(async () => {
      const status = await app.request("/repo_aaaaaa/index/zoekt")
      expect(await status.json()).toEqual({
        status: "failed",
        error: CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY,
      })
    })
  })

  // A backend from before the 202 sends no `Prefer: respond-async`: it gets
  // the answer when the phase ends, so the deploy order does not matter.
  describe("for a request with no Prefer: respond-async", () => {
    it("answers 200 when the phase ends, and starts no phase run to read back", async () => {
      phaseZoektMock.mockResolvedValue(undefined)
      const app = createTestApp()
      const res = await app.request("/repo_aaaaaa/index/zoekt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ ok: true })
      expect(phaseZoektMock).toHaveBeenCalledTimes(1)
      expect((await app.request("/repo_aaaaaa/index/zoekt")).status).toBe(404)
    })

    it("returns the canonical memory-fit error when zoekt-index is SIGKILL'd", async () => {
      phaseZoektMock.mockRejectedValue(
        errorFromIndexerExit({
          exitCode: 137,
          stderr: "Killed",
          stdout: "",
          headline: "Command failed with exit code 137",
        }),
      )
      const app = createTestApp()
      const res = await app.request("/repo_aaaaaa/index/zoekt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(500)
      await expect(res.json()).resolves.toEqual({
        error: CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY,
      })
    })
  })
})
