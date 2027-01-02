import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { eq, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { OpenWorkflow } from "openworkflow"
import type { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { servedKnowledgeHeads } from "../../knowledge-reader/knowledge-reader.js"
import { skipPurgeSleeps } from "../../test/purge-sleeps.js"
import { MAX_CRASHED_STEP_ATTEMPTS } from "../crash-loop.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"
import {
  knowledgeProjection,
  knowledgeProjectionUnversioned,
} from "./knowledge-projection.js"
import {
  knowledgePurge,
  knowledgePurgeUnversioned,
  knowledgePurgeV2,
  knowledgePurgeV3,
} from "./knowledge-purge.js"
import {
  repositoryDeletion,
  repositoryDeletionUnversioned,
} from "./repository-deletion.js"

const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../../.env.local"), quiet: true })

// A PR number of its own gives this file its own OpenWorkflow namespace.
const pr = `pr-${Date.now()}${Math.floor(Math.random() * 1000)}`
const namespace = `preview-${pr}`
const orgId = `org_test_projection_guard_${Date.now()}`
const workspaceId = `ws_test_projection_guard_${Date.now()}`
const STEP = "project-knowledge-plane"

let backend: BackendPostgres
let ow: OpenWorkflow
const events: Record<string, unknown>[] = []

beforeAll(async () => {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error("DATABASE_URL is required")
  initDb(connectionString)
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Projection guard",
    createdAt: new Date(),
  })
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", pr)
  backend = await connectOpenWorkflowBackend(connectionString)
  ow = new OpenWorkflow({ backend })
  ow.implementWorkflow(knowledgeProjection.spec, knowledgeProjection.fn)
  ow.implementWorkflow(
    knowledgeProjectionUnversioned.spec,
    knowledgeProjectionUnversioned.fn,
  )
  ow.implementWorkflow(knowledgePurge.spec, knowledgePurge.fn)
  ow.implementWorkflow(knowledgePurgeV2.spec, knowledgePurgeV2.fn)
  ow.implementWorkflow(knowledgePurgeV3.spec, knowledgePurgeV3.fn)
  ow.implementWorkflow(repositoryDeletion.spec, repositoryDeletion.fn)
  ow.implementWorkflow(
    repositoryDeletionUnversioned.spec,
    repositoryDeletionUnversioned.fn,
  )
  ow.implementWorkflow(
    knowledgePurgeUnversioned.spec,
    knowledgePurgeUnversioned.fn,
  )
  // The events go to a drain, as in production.
  initLogger({
    env: { service: "ctxpipe-backend-test" },
    pretty: false,
    drain: (ctx) => void events.push(ctx.event as Record<string, unknown>),
  })
})

afterAll(async () => {
  initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
  await getSystemDb().execute(
    sql`delete from openworkflow.step_attempts where namespace_id = ${namespace}`,
  )
  await getSystemDb().execute(
    sql`delete from openworkflow.workflow_runs where namespace_id = ${namespace}`,
  )
  await withOrgDbContext(orgId, (db) =>
    db.delete(workspaces).where(eq(workspaces.orgId, orgId)),
  )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await backend.stop()
  vi.unstubAllEnvs()
  await closeDb()
})

/**
 * The attempts of the projection step that earlier workers left `running`
 * when they stopped in it (out of memory), as OpenWorkflow writes them
 * before the step body runs.
 */
async function crashedAttempts(runId: string, count: number) {
  for (let index = 0; index < count; index++)
    await getSystemDb().execute(sql`
      insert into openworkflow.step_attempts
        (namespace_id, id, workflow_run_id, step_name, kind, status, config,
         started_at, created_at, updated_at)
      values
        (${namespace}, ${`${runId}-crashed-${index}`}, ${runId}, ${STEP},
         'function', 'running', '{}'::jsonb, now(), now(), now())
    `)
}

async function stepAttempts(runId: string) {
  return (await backend.listStepAttempts({ workflowRunId: runId })).data
    .filter((attempt) => attempt.stepName === STEP)
    .map((attempt) => attempt.status)
}

it("fails a projection run whose worker stopped in its step again and again, logs the workflow, and the next run of the Workspace projects (CTX-1616)", async () => {
  const worker = ow.newWorker({ concurrency: 1 })
  try {
    // Queued and stopped: the earlier workers stopped in the step three
    // times before this worker claims the run.
    const looped = await ow.runWorkflow(knowledgeProjection.spec, {
      orgId,
      workspaceId,
    })
    await crashedAttempts(looped.workflowRun.id, MAX_CRASHED_STEP_ATTEMPTS)
    await worker.start()
    // OpenWorkflow gives the error of the run as JSON, so its quotes are
    // escaped.
    await expect(looped.result({ timeoutMs: 30_000 })).rejects.toThrow(
      new RegExp(
        `StepCrashLoopError.*The worker stopped ${MAX_CRASHED_STEP_ATTEMPTS} times during the step \\\\"${STEP}\\\\"`,
      ),
    )
    // The guard ends the step at once: no step retry, no projection.
    expect(await stepAttempts(looped.workflowRun.id)).toEqual([
      ...Array(MAX_CRASHED_STEP_ATTEMPTS).fill("running"),
      "completed",
    ])
    expect(
      events.filter((event) => event.step === "openworkflow.step-crash-loop"),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        workflow: "knowledge-projection",
        workflowRunId: looped.workflowRun.id,
        stepName: STEP,
        crashes: MAX_CRASHED_STEP_ATTEMPTS,
      }),
    ])

    // The next hydrate or push queues a new run, with its own count: its
    // step runs (the Workspace has no row, so it projects nothing).
    const next = await ow.runWorkflow(knowledgeProjection.spec, {
      orgId,
      workspaceId,
    })
    await expect(next.result({ timeoutMs: 30_000 })).resolves.toBeNull()
    expect(await stepAttempts(next.workflowRun.id)).toEqual(["completed"])
  } finally {
    await worker.stop()
  }
}, 120_000)

it.each([
  ["knowledge-projection", knowledgeProjection, knowledgeProjectionUnversioned],
  ["knowledge-purge", knowledgePurge, knowledgePurgeUnversioned],
  ["knowledge-purge", knowledgePurge, knowledgePurgeV2],
  ["knowledge-purge", knowledgePurge, knowledgePurgeV3],
  ["repository-deletion", repositoryDeletion, repositoryDeletionUnversioned],
] as const)(
  "during a rolling deploy, a worker of an earlier version gives a %s run of this version back, and a worker of this version runs it and the runs of the earlier version",
  async (name, workflow, earlierWorkflow) => {
    // The worker of the earlier version has only the runs of that version.
    // Its body stands for the old code: for an org with no flag row, the
    // projection was `off`, and the purge did not wait for the org delete.
    let oldBodyRuns = 0
    const oldRunner = new OpenWorkflow({ backend })
    oldRunner.implementWorkflow(earlierWorkflow.spec as never, async () => {
      oldBodyRuns += 1
      return null
    })
    const row = async (id: string) =>
      (
        await getSystemDb().execute<{ status: string; attempts: number }>(
          sql`select status, attempts from openworkflow.workflow_runs where id = ${id}`,
        )
      ).rows[0]
    // The Workspace and the repository have no row, so each run of this version
    // ends with no write.
    const [input, output] =
      name === "repository-deletion"
        ? [
            { orgId, repositoryId: "no-repository" },
            { deleted: false, alreadyGone: true },
          ]
        : [{ orgId, workspaceId }, null]

    // As the new migrate (the backfill) or the new backend (a delete) queues
    // it.
    // The union of the specs of the cases takes no input type.
    const queued = await ow.runWorkflow(workflow.spec as never, input)
    const oldWorker = oldRunner.newWorker({ concurrency: 1 })
    await oldWorker.start()
    try {
      await vi.waitFor(
        async () =>
          expect((await row(queued.workflowRun.id))?.attempts).toBe(1),
        { timeout: 30_000, interval: 200 },
      )
    } finally {
      await oldWorker.stop()
    }
    expect(oldBodyRuns).toBe(0)
    expect((await row(queued.workflowRun.id))?.status).toBe("pending")

    // An old worker or backend queued a run of its version.
    const earlier = await ow.runWorkflow(earlierWorkflow.spec as never, input)
    await getSystemDb().execute(
      sql`update openworkflow.workflow_runs set available_at = now() where id = ${queued.workflowRun.id}`,
    )
    const worker = ow.newWorker({ concurrency: 1 })
    await worker.start()
    try {
      for (const run of [queued, earlier])
        await vi.waitFor(
          async () => {
            await skipPurgeSleeps(orgId)
            expect(await run.result({ timeoutMs: 1000 })).toEqual(output)
          },
          { timeout: 30_000, interval: 100 },
        )
    } finally {
      await worker.stop()
    }
    expect(oldBodyRuns).toBe(0)
  },
  120_000,
)

it("logs the error of each failed attempt of the projection step, and a read of the Workspace gives the failure (CTX-1777)", async () => {
  // Model settings that serve the plane, and a ClickHouse that refuses each
  // connection: the step fails in the writer.
  vi.stubEnv("MODEL_PROVIDER", "openrouter")
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  vi.stubEnv("MODEL_PROVIDER_URL", "")
  vi.stubEnv("MODEL_PROVIDER_ALLOWLIST", "")
  vi.stubEnv("CLICKHOUSE_URL", "http://127.0.0.1:1")
  const failingId = `ws_test_projection_log_${Date.now()}`
  await withOrgDbContext(orgId, (db) =>
    db.insert(workspaces).values({
      id: failingId,
      orgId,
      slug: failingId.replaceAll("_", "-"),
      displayName: "Projection log",
      workspaceRepositoryUrl: `https://github.com/example/${failingId}.git`,
      desiredDefaultBranch: "main",
      desiredSha: "a".repeat(40),
    }),
  )
  const worker = ow.newWorker({ concurrency: 1 })
  try {
    const failing = await ow.runWorkflow(knowledgeProjection.spec, {
      orgId,
      workspaceId: failingId,
    })
    await worker.start()
    await vi.waitFor(
      async () =>
        expect(await stepAttempts(failing.workflowRun.id)).toContain("failed"),
      { timeout: 30_000, interval: 200 },
    )
    expect(
      events.filter(
        (event) =>
          event.step === `knowledge-projection.step.${STEP}.attempt_failed`,
      ),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        workflow: "knowledge-projection",
        workspaceId: failingId,
        workflowRunId: failing.workflowRun.id,
        stepName: STEP,
        errMessage: expect.any(String),
      }),
    ])
    await expect(
      servedKnowledgeHeads(orgId, [failingId], "main"),
    ).rejects.toThrow(/The knowledge projection of the branch main failed/)
    // A read with no branch gives the failure too, not a time to wait.
    await expect(servedKnowledgeHeads(orgId, [failingId])).rejects.toThrow(
      /The knowledge projection of the default branch failed/,
    )
  } finally {
    await worker.stop()
    vi.unstubAllEnvs()
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", pr)
  }
}, 120_000)
