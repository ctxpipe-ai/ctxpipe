import { initLogger } from "evlog"
import { OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it } from "vitest"

import { reingestUpgradeKey } from "../../domain/upgrades/keys.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

beforeAll(async () => {
  seed = await seedSourcesOrg("reingest_failed_run")
})

afterAll(async () => {
  initLogger({ enabled: false })
  const { closeOpenWorkflowClient } = await import("../client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
})

it(
  "reports a failed ingestion run with a text of ctxpipe, and logs its class and not its message",
  { timeout: 60_000 },
  async () => {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error("DATABASE_URL is required")
    const { repositoryIngestionV2 } =
      await import("./repository-ingestion-v2.js")
    const {
      defineWorkspaceUpgradeReingestRepository,
      workspaceUpgradeReingest,
    } = await import("./workspace-upgrade-reingest.js")
    const repositoryRun = defineWorkspaceUpgradeReingestRepository({
      polls: { firstPollSeconds: 1, maxRunPollSeconds: 1 },
    })
    // setup-evlog turns evlog off; this test reads the line of the failure.
    const events: string[] = []
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        events.push(JSON.stringify(ctx.event))
      },
    })
    const backend = await connectOpenWorkflowBackend(url)
    const runner = new OpenWorkflow({ backend })
    runner.implementWorkflow(repositoryRun.spec, repositoryRun.fn)
    // A stand-in ingestion that fails as a command in the sandbox does.
    runner.implementWorkflow(repositoryIngestionV2.spec, async () => {
      throw new RangeError(
        "fatal: https://git.example.org/team/internal-detail",
      )
    })
    const worker = runner.newWorker({ concurrency: 2 })
    await worker.start()
    try {
      // The repository run stops its ingestion run when this run ended.
      const upgrade = await runner.runWorkflow(
        workspaceUpgradeReingest.spec,
        {
          orgId: seed.orgId,
          workspaceId: "ws_failed_run",
          key: reingestUpgradeKey("3"),
        },
        { availableAt: new Date(Date.now() + 3_600_000) },
      )
      const run = await runner.runWorkflow(repositoryRun.spec, {
        orgId: seed.orgId,
        workspaceId: "ws_failed_run",
        upgradeRunId: upgrade.workflowRun.id,
        repository: "team/app",
        url: "https://git.example.org/team/app",
        githubConnectionId: null,
        sha: "a".repeat(40),
        authorTime: "2026-01-01T00:00:00.000Z",
      })
      const result = await run.result({ timeoutMs: 45_000 })
      await upgrade.cancel()
      expect(result).toMatchObject({
        status: "failed",
        report: [
          "The ingestion run failed: ctxpipe does not know the cause. The log of ctxpipe has more about it.",
        ],
      })
      const line = events.find((event) => event.includes("ingestion-failed"))
      expect(line).toContain('"errorClass":"RangeError"')
      expect(line).toContain(result.runId ?? "no run")
      expect(line).not.toContain("internal-detail")
    } finally {
      await worker.stop()
      await backend.stop()
    }
  },
)
