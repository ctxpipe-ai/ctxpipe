import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { expect, it } from "vitest"

import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { repositories } from "../../db/schema/repositories.js"
import { generateObjectId } from "../../lib/id.js"
import { saveGitlabConnection } from "../../models/gitlab-connector.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { insertProjectedSourceRows } from "../../test/workspace-links-fixture.js"
import { workspaceTipCheck } from "./workspace-tip-check.js"

// The hourly check of linked gitlab.com repositories (ADR-085), with a real
// Postgres, Git and OpenWorkflow. No worker runs the ingestion here; the test
// reads the queued runs.
it(
  "checks the other repositories during an outage of GitLab for one, and ingests a push that no webhook reported",
  { timeout: 90_000 },
  async () => {
    await withNativeHydrationFixture({}, async (f) => {
      await f.publish()
      const orgId = f.org.id
      f.server.use(
        ...githubCoverage().handlers,
        http.get(
          "https://gitlab.com/api/v4/projects/:path/repository/branches",
          ({ params }) =>
            params.path === "acme/down"
              ? HttpResponse.json({}, { status: 502 })
              : HttpResponse.json([{ name: "main" }]),
        ),
      )
      // The fixture repository stands in for acme/web on gitlab.com.
      const restore = usePlainGitNetwork({
        lookup: async () => [{ address: "172.65.251.78" }],
        gitConfig: [
          [`url.${f.remote}.insteadOf`, "https://gitlab.com/acme/web.git"],
          ["protocol.file.allow", "always"],
        ],
      })
      const ids = {
        down: generateObjectId("repo"),
        web: generateObjectId("repo"),
      }
      try {
        await saveGitlabConnection({
          orgId,
          env: parseEnv(process.env),
          accessToken: "glpat-fixture",
          tokenName: "ctxpipe",
          tokenExpiresAt: null,
        })
        await withOrgDbContext(orgId, async (db) => {
          // GitHub confirmed that the connection covers the Workspace
          // repository, so its sources can use the GitLab token.
          await db
            .delete(repositories)
            .where(eq(repositories.gitUrl, f.workspaceUrl))
          const connectionId = generateObjectId("con")
          await db.insert(connections).values({
            id: connectionId,
            orgId,
            type: "github",
            config: {
              installationId: 1,
              ingestAllRepositories: false,
              includeFutureRepos: false,
            },
          })
          await db.insert(repositories).values({
            id: generateObjectId("repo"),
            orgId,
            name: "workspace",
            gitUrl: f.workspaceUrl,
            githubConnectionId: connectionId,
          })
          for (const name of ["down", "web"] as const) {
            const url = `https://gitlab.com/acme/${name}`
            await db
              .insert(repositories)
              .values({ id: ids[name], orgId, name, gitUrl: url })
            await insertProjectedSourceRows(db, [
              {
                id: generateObjectId("wsrc"),
                orgId,
                workspaceId: f.workspaceId,
                sourceKey: `sources/git/gitlab.com/${name}.md`,
                provider: "git",
                connectionId: null,
                scope: { url },
                status: "ok",
                statusDetail: null,
                revision: f.sha,
              },
            ])
          }
        })
        const run = await f.runner.runWorkflow(workspaceTipCheck.spec, {
          orgId,
          hour: "2026-12-27T01",
        })
        await expect(run.result({ timeoutMs: 30_000 })).resolves.toMatchObject({
          linkedUpdated: 1,
        })
        const { rows } = await getSystemDb().execute(
          sql`select distinct input->>'repositoryId' as id from openworkflow.workflow_runs where workflow_name = 'repository-ingestion-orchestrator' and input->>'orgId' = ${orgId}`,
        )
        const queued = rows.map((row) => row.id)
        expect(queued).toContain(ids.web)
        expect(queued).not.toContain(ids.down)
      } finally {
        restore()
      }
    })
  },
)
