import { eq, sql } from "drizzle-orm"
import { expect, it, onTestFinished } from "vitest"

import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { saveBitbucketConnection } from "../../models/bitbucket-connector.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { insertProjectedSourceRows } from "../../test/workspace-links-fixture.js"
import { workspaceSourcesSync } from "./workspace-sources-sync.js"

it(
  "starts one more full sync an hour after the request limit stopped a sync, however many syncs it stopped",
  { timeout: 90_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable" },
      async (f) => {
        await f.publish()
        const orgId = f.org.id
        const { fake, handlers } = bitbucketApi()
        f.server.use(...handlers)
        fake.tokens.set("token-1", ["acme/web"])
        fake.repositories.set("acme/web", [
          { id: 1, updatedAt: "2026-12-01T00:00:00.000000+00:00" },
        ])
        fake.left = 0
        const connectionId = await saveBitbucketConnection({
          orgId,
          env: parseEnv(process.env),
          accessToken: "token-1",
          repository: "acme/web",
          requests: 0,
        })
        if (!connectionId) throw new Error("No connection")
        await withOrgDbContext(orgId, async (db) => {
          const [workspace] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, f.workspaceId))
          if (!workspace) throw new Error("No Workspace")
          // The GitHub App covers the Workspace repository.
          await db.insert(repositories).values({
            id: generateObjectId("repo"),
            orgId,
            name: "workspace",
            gitUrl: workspace.workspaceRepositoryUrl,
            githubConnectionId: workspace.githubConnectionId,
          })
          await insertProjectedSourceRows(db, [
            {
              id: generateObjectId("wsrc"),
              orgId,
              workspaceId: f.workspaceId,
              sourceKey: "sources/bitbucket/web.md",
              provider: "bitbucket",
              connectionId,
              scope: { repositories: ["acme/web"] },
              status: "ok",
              statusDetail: null,
              revision: f.sha,
            },
          ])
        })
        // The worker of the fixture does not run this workflow.
        await f.worker.stop()
        f.runner.implementWorkflow(
          workspaceSourcesSync.spec,
          workspaceSourcesSync.fn,
        )
        const worker = f.runner.newWorker()
        await worker.start()
        onTestFinished(() => worker.stop())
        const started = Date.now()
        for (let sync = 0; sync < 2; sync += 1) {
          const run = await f.runner.runWorkflow(workspaceSourcesSync.spec, {
            kind: "connection",
            orgId,
            connectionId,
            provider: "bitbucket",
          })
          expect(await run.result({ timeoutMs: 30_000 })).toMatchObject({
            continueLater: true,
          })
        }
        const { rows } = await getSystemDb().execute<{ at: string }>(
          sql`select available_at as at from openworkflow.workflow_runs where input->>'connectionId' = ${connectionId} and status = 'pending'`,
        )
        // A new clock hour between the two syncs gives a second run.
        const hours =
          Math.floor(Date.now() / 3_600_000) - Math.floor(started / 3_600_000)
        expect(rows).toHaveLength(1 + hours)
        for (const { at } of rows)
          expect(
            Math.abs(new Date(at).getTime() - started - 3_600_000),
          ).toBeLessThan(60_000)
      },
    )
  },
)
