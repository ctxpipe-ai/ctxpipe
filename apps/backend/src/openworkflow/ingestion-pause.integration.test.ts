import { eq } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest"

import { withOrgIdContext } from "../auth/withAuth.js"
import { withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"
import { reingestUpgradeKey } from "../domain/upgrades/keys.js"
import { replaceWorkspaceSourceRows } from "../models/workspace-sources.js"
import { setBillingPlan, turnBillingOn } from "../test/billing-plan.js"
import { seedSourcesOrg } from "../test/workspace-sources-fixture.js"
import { connectOpenWorkflowBackend } from "./storable-backend.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

beforeAll(async () => {
  seed = await seedSourcesOrg("ingestion_pause")
  await turnBillingOn(seed.orgId)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  const { closeOpenWorkflowClient } = await import("./client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
})

const setState = (state: "active" | "ingestion_paused") =>
  setBillingPlan(seed.orgId, { state })

/** A worker that runs the real parent workflows, with a stand-in ingestion. */
async function startWorker(
  ingested: string[],
  implement: (runner: OpenWorkflow) => void = () => undefined,
) {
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
  implement(runner)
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

it(
  "applies a lower limit before the held runs go on",
  { timeout: 60_000 },
  async () => {
    const { enqueueRepositoryIngestionWorkflow } =
      await import("./enqueue-repository-ingestion.js")
    const workspaceId = await seed.addWorkspace("pause-limit")
    const names = ["kept", "stopped"]
    const id = (name: string) => `repo_${name}_${seed.suffix}`
    const gitUrl = (name: string) => `https://git.example.org/team/${name}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(repositories).values(
        names.map((name) => ({
          id: id(name),
          orgId: seed.orgId,
          name,
          gitUrl: gitUrl(name),
          lastIngestedHash: "a".repeat(40),
        })),
      ),
    )
    // Two projections: the first source is the oldest.
    for (const count of [1, 2])
      await replaceWorkspaceSourceRows({
        orgId: seed.orgId,
        workspaceId,
        revision: String(count).padStart(40, "0"),
        rows: names.slice(0, count).map((name) => ({
          sourceKey: `sources/git/git.example.org/${name}.md`,
          provider: "git",
          connectionId: null,
          scope: { url: gitUrl(name) },
          status: "ok",
          statusDetail: null,
        })),
      })
    await setState("ingestion_paused")
    for (const name of names)
      await enqueueRepositoryIngestionWorkflow(
        { orgId: seed.orgId, repositoryId: id(name) },
        { error: () => undefined },
      )
    const ingested: string[] = []
    const backend = await startWorker(ingested)
    const held = async () =>
      (await backend.listWorkflowRuns({ limit: 100 })).data.filter(
        (run) =>
          run.workflowName === "repository-ingestion-orchestrator" &&
          names.some(
            (name) =>
              (run.input as { repositoryId: string }).repositoryId === id(name),
          ),
      )

    // One request ends the pause and lowers the limit.
    await setBillingPlan(seed.orgId, { sourceLimit: 1 })
    await vi.waitFor(
      async () =>
        expect((await held()).map((run) => run.status)).toEqual([
          "completed",
          "completed",
        ]),
      { timeout: 20_000, interval: 200 },
    )
    expect(ingested).toEqual([id("kept")])
    const [stopped] = await withOrgDbContext(seed.orgId, (db) =>
      db
        .select()
        .from(repositories)
        .where(eq(repositories.id, id("stopped"))),
    )
    expect(stopped).toMatchObject({ indexingStatus: "ready", indexReady: true })
  },
)

it(
  "holds an approved re-ingestion before it starts an ingestion run",
  { timeout: 60_000 },
  async () => {
    const { workspaceUpgradeReingestRepository } =
      await import("./workflows/workspace-upgrade-reingest.js")
    const { repositoryIngestionV2 } =
      await import("./workflows/repository-ingestion-v2.js")
    await setState("ingestion_paused")
    const backend = await startWorker([], (runner) => {
      runner.implementWorkflow(
        workspaceUpgradeReingestRepository.spec,
        workspaceUpgradeReingestRepository.fn,
      )
    })
    const runner = new OpenWorkflow({ backend })
    const parent = await runner.runWorkflow(
      workspaceUpgradeReingestRepository.spec,
      {
        orgId: seed.orgId,
        workspaceId: "ws_pause",
        upgradeRunId: "run_pause",
        repository: "team/app",
        url: "https://git.example.org/team/app",
        githubConnectionId: null,
        sha: "a".repeat(40),
        authorTime: "2026-01-01T00:00:00.000Z",
      },
    )
    const runs = async () =>
      (await backend.listWorkflowRuns({ limit: 100 })).data.filter(
        (run) => run.workflowName === repositoryIngestionV2.spec.name,
      )
    await vi.waitFor(
      async () =>
        expect(
          (
            await backend.listStepAttempts({
              workflowRunId: parent.workflowRun.id,
              limit: 100,
            })
          ).data.map((step) => step.stepName),
        ).toContain("await-ingestion-resumed"),
      { timeout: 20_000, interval: 200 },
    )
    expect(await runs()).toEqual([])
    await setState("active")
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1), {
      timeout: 20_000,
      interval: 200,
    })
    await parent.cancel()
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
