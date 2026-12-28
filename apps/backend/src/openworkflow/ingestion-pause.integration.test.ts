import { eq } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest"

import { withOrgIdContext } from "../auth/withAuth.js"
import { withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"
import { reingestUpgradeKey } from "../domain/upgrades/keys.js"
import { BILLING_TEST_ENV, putBillingPlan } from "../test/billing-plan.js"
import { seedSourcesOrg } from "../test/workspace-sources-fixture.js"
import { connectOpenWorkflowBackend } from "./storable-backend.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

beforeAll(async () => {
  seed = await seedSourcesOrg("ingestion_pause")
  for (const [name, value] of Object.entries(BILLING_TEST_ENV))
    vi.stubEnv(name, value)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  const { closeOpenWorkflowClient } = await import("./client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
})

const setState = async (state: "active" | "ingestion_paused") =>
  expect(
    await putBillingPlan(seed.orgId, {
      v: 1,
      asOf: new Date().toISOString(),
      ref: null,
      plan: { name: "Blue", sourceLimit: null, state },
    }),
  ).toMatchObject({ status: 200 })

/** A worker that runs the real parent workflows, with a stand-in ingestion. */
async function startWorker(ingested: string[]) {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required")
  const { repositoryIngestion } =
    await import("./workflows/repository-ingestion.js")
  const { repositoryIngestionOrchestrator } =
    await import("./workflows/repository-ingestion-orchestrator.js")
  const { workspaceSourcesSync } =
    await import("./workflows/workspace-sources-sync.js")
  const backend = await connectOpenWorkflowBackend(url)
  const runner = new OpenWorkflow({ backend })
  runner.implementWorkflow(
    repositoryIngestionOrchestrator.spec,
    repositoryIngestionOrchestrator.fn,
  )
  runner.implementWorkflow(workspaceSourcesSync.spec, workspaceSourcesSync.fn)
  runner.implementWorkflow(repositoryIngestion.spec, async ({ input }) => {
    ingested.push(input.repositoryId)
    return {
      aborted: "repository_deleted" as const,
      repositoryId: input.repositoryId,
    }
  })
  const worker = runner.newWorker({ concurrency: 2 })
  await worker.start()
  onTestFinished(async () => {
    await worker.stop()
    await backend.stop()
  })
  return backend
}

it(
  "holds each ingestion and sync during a pause, and runs them when the pause ends",
  { timeout: 60_000 },
  async () => {
    const { enqueueRepositoryIngestionWorkflow } =
      await import("./enqueue-repository-ingestion.js")
    const { enqueueConnectionSourcesSync } =
      await import("../domain/workspace-sources/enqueue.js")
    const repositoryId = `repo_pause_${seed.suffix}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(repositories).values({
        id: repositoryId,
        orgId: seed.orgId,
        name: "app",
        gitUrl: "https://git.example.org/team/app",
      }),
    )
    const connectionId = await seed.addConnection("linear")
    const ingested: string[] = []
    const backend = await startWorker(ingested)
    const runOf = async (workflowName: string) =>
      (await backend.listWorkflowRuns({ limit: 100 })).data.filter(
        (run) => run.workflowName === workflowName,
      )
    /** The run waits for a signal: it has no worker, and it did not end. */
    const waits = async (workflowName: string) => {
      const [run] = await runOf(workflowName)
      const steps = await backend.listStepAttempts({
        workflowRunId: run?.id ?? "",
        limit: 100,
      })
      return steps.data.some(
        (step) =>
          step.stepName === "await-ingestion-resumed" &&
          step.status === "running",
      )
    }
    const push = () =>
      enqueueRepositoryIngestionWorkflow(
        { orgId: seed.orgId, repositoryId },
        { error: () => undefined },
      )

    await setState("ingestion_paused")
    const first = await push()
    await enqueueConnectionSourcesSync({
      orgId: seed.orgId,
      connectionId,
      provider: "linear",
    })
    await vi.waitFor(
      async () => {
        expect(await waits("repository-ingestion-orchestrator")).toBe(true)
        expect(await waits("workspace-sources-sync")).toBe(true)
      },
      { timeout: 20_000, interval: 200 },
    )
    // A later push joins the run that waits.
    expect(await push()).toEqual(first)
    const [repository] = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(repositories).where(eq(repositories.id, repositoryId)),
    )
    expect(repository?.indexingStatus).toBe("queued")
    expect(ingested).toEqual([])

    await setState("active")
    await vi.waitFor(
      async () => {
        expect(ingested).toEqual([repositoryId])
        expect(
          (await runOf("workspace-sources-sync")).map((run) => run.status),
        ).toEqual(["completed"])
      },
      { timeout: 20_000, interval: 200 },
    )
  },
)

it("refuses a re-ingestion upgrade during a pause", async () => {
  const { startWorkspaceUpgrade } = await import("../domain/upgrades/start.js")
  const { insertWorkspaceUpgradeRow } =
    await import("../models/workspace-upgrades.js")
  const workspaceId = await seed.addWorkspace("pause-upgrade")
  const key = reingestUpgradeKey("3")
  await setState("ingestion_paused")
  await withOrgIdContext({ id: seed.orgId, slug: seed.orgId }, async () => {
    await insertWorkspaceUpgradeRow({
      workspaceId,
      generation: 1,
      status: "awaiting_operator",
      upgrade: { key, fromFormat: 3, targetFormat: 3 },
    })
    expect(
      await startWorkspaceUpgrade({
        orgId: seed.orgId,
        workspaceId,
        key,
        userId: "user_owner",
      }),
    ).toEqual({ kind: "ingestion_paused" })
  })
})
