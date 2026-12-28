import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterEach, expect, it, vi } from "vitest"

import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { generateObjectId } from "../../lib/id.js"
import { saveGitlabConnection } from "../../models/gitlab-connector.js"
import { storeOrganizationPlan } from "../../models/organization-plan.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { turnBillingOn } from "../../test/billing-plan.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { insertProjectedSourceRows } from "../../test/workspace-links-fixture.js"
import { workspaceTipCheck } from "./workspace-tip-check.js"

// The hourly check of linked gitlab.com repositories (ADR-085), with a real
// Postgres, Git and OpenWorkflow. No worker runs the ingestion here; the test
// reads the queued runs.
afterEach(() => {
  vi.unstubAllEnvs()
})

/**
 * One check of an org with three gitlab.com sources and a plan for two of
 * them: the repositories that it ingests, and the ones that it asked GitLab for.
 */
async function check(state: "active" | "ingestion_paused") {
  let checked:
    | { result: unknown; ingested: Set<string>; askedGitlab: Set<unknown> }
    | undefined
  await withNativeHydrationFixture({ github: true }, async (f) => {
    await f.publish()
    const orgId = f.org.id
    await turnBillingOn(orgId)
    await storeOrganizationPlan(orgId, {
      ref: null,
      plan: { name: "Blue", sourceLimit: 2, state },
      asOf: new Date(),
    })
    const askedGitlab = new Set<unknown>()
    f.server.use(
      ...githubCoverage().handlers,
      http.get(
        "https://gitlab.com/api/v4/projects/:path/repository/branches",
        ({ params }) => {
          askedGitlab.add(params.path)
          return params.path === "acme/down"
            ? HttpResponse.json({}, { status: 502 })
            : HttpResponse.json([{ name: "main" }])
        },
      ),
    )
    // The fixture repository stands in for two repositories on gitlab.com.
    const restore = usePlainGitNetwork({
      lookup: async () => [{ address: "172.65.251.78" }],
      gitConfig: [
        [`url.${f.remote}.insteadOf`, "https://gitlab.com/acme/web.git"],
        [`url.${f.remote}.insteadOf`, "https://gitlab.com/acme/extra.git"],
        ["protocol.file.allow", "always"],
      ],
    })
    const ids = {
      down: generateObjectId("repo"),
      web: generateObjectId("repo"),
      // The newest source, which has no place under the limit of two.
      extra: generateObjectId("repo"),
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
        await db.insert(repositories).values({
          id: generateObjectId("repo"),
          orgId,
          name: "workspace",
          gitUrl: f.workspaceUrl,
          githubConnectionId: f.connectionId,
        })
        for (const name of ["down", "web", "extra"] as const) {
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
              createdAt: new Date(name === "extra" ? 2_000 : 1_000),
            },
          ])
        }
      })
      const run = await f.runner.runWorkflow(workspaceTipCheck.spec, {
        orgId,
        hour: "2026-12-27T01",
      })
      const result = await run.result({ timeoutMs: 30_000 })
      const { rows } = await getSystemDb().execute(
        sql`select distinct input->>'repositoryId' as id from openworkflow.workflow_runs where workflow_name = 'repository-ingestion-orchestrator' and input->>'orgId' = ${orgId}`,
      )
      const queued = rows.map((row) => row.id)
      checked = {
        result,
        ingested: new Set(
          (["down", "web", "extra"] as const).filter((name) =>
            queued.includes(ids[name]),
          ),
        ),
        askedGitlab,
      }
    } finally {
      restore()
    }
  })
  if (!checked) throw new Error("The check did not run")
  return checked
}

it(
  "checks the other repositories during an outage of GitLab for one, ingests a push that no webhook reported, and leaves out a source over the limit",
  { timeout: 90_000 },
  async () => {
    const { ingested, askedGitlab } = await check("active")
    expect(ingested).toEqual(new Set(["web"]))
    expect(askedGitlab).toEqual(new Set(["acme/down", "acme/web"]))
  },
)

it(
  "ingests nothing and asks GitLab nothing during a pause",
  { timeout: 90_000 },
  async () => {
    const { result, ingested, askedGitlab } = await check("ingestion_paused")
    expect(result).toMatchObject({ linkedUpdated: 0 })
    expect(ingested).toEqual(new Set())
    expect(askedGitlab).toEqual(new Set())
  },
)
