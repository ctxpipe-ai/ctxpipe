import { OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { repositoryCheckouts } from "../../db/schema/repository_checkouts.js"
import {
  getRepositoryForOrg,
  DEFAULT_CHECKOUT_KEY,
} from "../../models/repositories.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

beforeAll(async () => {
  seed = await seedSourcesOrg("refused_url")
})

afterAll(async () => {
  vi.unstubAllEnvs()
  const { closeOpenWorkflowClient } = await import("../client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
})

it(
  "shows the rule that refused the plain git URL of a repository",
  { timeout: 60_000 },
  async () => {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error("DATABASE_URL is required")
    const { enqueueRepositoryIngestionWorkflow } =
      await import("../enqueue-repository-ingestion.js")
    const { repositoryIngestion } = await import("./repository-ingestion.js")
    const { repositoryIngestionOrchestrator } =
      await import("./repository-ingestion-orchestrator.js")
    const repositoryId = `repo_refused_${seed.suffix}`
    // The port breaks a rule, so ctxpipe does not read this repository.
    await withOrgDbContext(seed.orgId, async (db) => {
      await db.insert(repositories).values({
        id: repositoryId,
        orgId: seed.orgId,
        name: "app",
        gitUrl: "https://git.example.org:8443/team/app",
      })
      await db.insert(repositoryCheckouts).values({
        id: `checkout_${repositoryId}`,
        orgId: seed.orgId,
        repositoryId,
        checkoutKey: DEFAULT_CHECKOUT_KEY,
      })
    })
    const backend = await connectOpenWorkflowBackend(url)
    const runner = new OpenWorkflow({ backend })
    runner.implementWorkflow(repositoryIngestion.spec, repositoryIngestion.fn)
    runner.implementWorkflow(
      repositoryIngestionOrchestrator.spec,
      repositoryIngestionOrchestrator.fn,
    )
    const worker = runner.newWorker({ concurrency: 2 })
    await worker.start()
    try {
      await enqueueRepositoryIngestionWorkflow(
        { orgId: seed.orgId, repositoryId },
        { error: () => undefined },
      )
      const rule =
        "A plain git URL must use the default HTTPS port. Plain git sources must use an https:// URL. ssh (git@… or ssh://), git:// and file:// are not supported."
      // The status that the user reads comes from the run.
      await expect
        .poll(() => getRepositoryForOrg(seed.orgId, repositoryId), {
          timeout: 40_000,
        })
        .toMatchObject({ indexingStatus: "failed", indexingError: rule })
      // The row keeps the same text.
      expect(
        await withOrgDbContext(seed.orgId, (db) =>
          db
            .select({ indexingError: repositories.indexingError })
            .from(repositories),
        ),
      ).toEqual([{ indexingError: rule }])
    } finally {
      await worker.stop()
      await backend.stop()
    }
  },
)
