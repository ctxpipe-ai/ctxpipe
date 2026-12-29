import { sql } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb } from "../../db/client.js"
import { saveBitbucketConnection } from "../../models/bitbucket-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"

const { fake, handlers } = bitbucketApi()
useMswServer(...githubCoverage().handlers, ...handlers)
let seed: Awaited<ReturnType<typeof seedSourcesOrg>>

beforeAll(async () => {
  seed = await seedSourcesOrg("sources_continue")
})
afterAll(async () => {
  await getSystemDb().execute(
    sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seed.orgId}`,
  )
  const { closeOpenWorkflowClient } = await import("../client.js")
  await closeOpenWorkflowClient()
  await seed.cleanup()
})

it(
  "starts one more full sync an hour after the request limit stopped a sync, however many syncs it stopped",
  { timeout: 60_000 },
  async () => {
    fake.tokens.set("token-1", ["acme/web"])
    fake.repositories.set("acme/web", [
      { id: 1, updatedAt: "2026-12-01T00:00:00.000000+00:00" },
    ])
    fake.left = 0
    const connectionId = await saveBitbucketConnection({
      orgId: seed.orgId,
      env: parseEnv(process.env),
      accessToken: "token-1",
      repository: "acme/web",
    })
    if (!connectionId) throw new Error("No connection")
    const workspaceId = await seed.addWorkspace("bb-continue")
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: [
        {
          sourceKey: "sources/bitbucket/web.md",
          provider: "bitbucket",
          connectionId,
          scope: { repositories: ["acme/web"] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })
    const { workspaceSourcesSync } = await import("./workspace-sources-sync.js")
    const backend = await connectOpenWorkflowBackend(
      process.env.DATABASE_URL ?? "",
    )
    const runner = new OpenWorkflow({ backend })
    runner.implementWorkflow(workspaceSourcesSync.spec, workspaceSourcesSync.fn)
    const worker = runner.newWorker({ concurrency: 1 })
    await worker.start()
    const started = Date.now()
    try {
      for (let sync = 0; sync < 2; sync += 1) {
        const run = await runner.runWorkflow(workspaceSourcesSync.spec, {
          kind: "connection",
          orgId: seed.orgId,
          connectionId,
          provider: "bitbucket",
        })
        expect(await run.result({ timeoutMs: 20_000 })).toMatchObject({
          continueLater: true,
        })
      }
    } finally {
      await worker.stop()
      await backend.stop()
    }
    const { rows } = await getSystemDb().execute<{ at: string }>(
      sql`select available_at as at from openworkflow.workflow_runs where input->>'connectionId' = ${connectionId} and status = 'pending'`,
    )
    // A new clock hour between the two syncs gives a second run.
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThanOrEqual(
      Math.floor(Date.now() / 3_600_000) - Math.floor(started / 3_600_000) + 1,
    )
    for (const { at } of rows)
      expect(
        Math.abs(new Date(at).getTime() - started - 3_600_000),
      ).toBeLessThan(60_000)
  },
)
