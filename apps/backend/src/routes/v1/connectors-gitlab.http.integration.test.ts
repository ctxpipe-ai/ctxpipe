import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { useMswServer } from "../../../test/msw.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../db/client.js"
import { members } from "../../db/schema/auth.js"
import {
  connectionDirectory,
  connections,
} from "../../db/schema/connections.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import {
  getGitlabWebhookTarget,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import { setOrgFeature } from "../../models/org-features.js"
import { storeOrganizationPlan } from "../../models/organization-plan.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { turnBillingOn } from "../../test/billing-plan.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time.
vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
})

const GOOD_TOKEN = "glpat-good-fixture"
const API = "https://gitlab.com/api/v4"
const mswServer = useMswServer(
  http.get(`${API}/personal_access_tokens/self`, ({ request }) =>
    request.headers.get("authorization") === `Bearer ${GOOD_TOKEN}`
      ? HttpResponse.json({
          name: "ctxpipe reader",
          scopes: ["read_api", "read_repository"],
          expires_at: "2027-06-30",
        })
      : HttpResponse.json({ message: "401 Unauthorized" }, { status: 401 }),
  ),
  http.get(`${API}/projects`, () => HttpResponse.json([{ id: 1 }])),
)

describe("GitLab connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  const env = parseEnv(process.env as Record<string, string | undefined>)

  const requestAs = (who: SeededOrg, path: string, init: RequestInit = {}) => {
    const app = new OpenAPIHono<AppEnv>()
    app.use(contextStorage())
    app.use(evlog())
    app.use(withTestRequestLogger)
    app.use("*", async (c, next) => {
      c.set("env", env)
      c.set("user", null)
      c.set("session", null)
      c.set("oauthReferenceId", null)
      c.set("oauthClientId", null)
      c.set("orgApiKey", null)
      c.set("personalApiKeyId", null)
      c.set("orgSlug", null)
      c.set("orgId", null)
      await next()
    })
    registerV1Routes(app)
    return app.request(
      `http://backend.test/${who.orgSlug}/api/v1/connectors${path}`,
      {
        ...init,
        headers: { cookie: who.cookie, "content-type": "application/json" },
      },
    )
  }
  const post = (path: string, body: object, who = seed) =>
    requestAs(who, path, { method: "POST", body: JSON.stringify(body) })
  const status = (connectionId: string, who = seed) =>
    requestAs(who, `/gitlab/status?connectionId=${connectionId}`)
  const connect = async () => {
    const res = await post("/gitlab", { accessToken: GOOD_TOKEN })
    expect(res.status).toBe(200)
    return ((await res.json()) as { connectionId: string }).connectionId
  }
  const rows = () =>
    withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  afterAll(async () => {
    for (const cleaned of [otherSeed, seed]) {
      if (!cleaned) continue
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      await getSystemDb().execute(
        sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${cleaned.orgId}`,
      )
      await withOrgDbContext(cleaned.orgId, async (db) => {
        await db
          .delete(repositories)
          .where(eq(repositories.orgId, cleaned.orgId))
        await db.delete(workspaces).where(eq(workspaces.orgId, cleaned.orgId))
        await db.delete(connections).where(eq(connections.orgId, cleaned.orgId))
      })
      await getSystemDb()
        .delete(connectionDirectory)
        .where(eq(connectionDirectory.orgId, cleaned.orgId))
      await cleanupSeededOrg(cleaned)
    }
    vi.unstubAllEnvs()
  })

  it("stores a checked token encrypted, and no answer holds it", async () => {
    const connectionId = await connect()

    expect(JSON.stringify(await rows())).not.toContain(GOOD_TOKEN)
    const text = await (await status(connectionId)).text()
    expect(JSON.parse(text)).toEqual({
      status: "installed",
      tokenName: "ctxpipe reader",
      tokenExpiresAt: "2027-06-30",
      webhookUrl: `${env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/gitlab/${connectionId}`,
      webhookConfigured: false,
    })
    const list = await (await requestAs(seed, "")).json()
    expect(list).toMatchObject({
      items: [
        {
          id: connectionId,
          type: "gitlab",
          displayName: "ctxpipe reader",
          status: "connected",
        },
      ],
    })
  })

  it("gives the reason for a refused token, and saves nothing", async () => {
    const before = await rows()
    const res = await post("/gitlab", { accessToken: "glpat-bad" })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: expect.stringContaining("does not accept this access token"),
    })
    expect(await rows()).toHaveLength(before.length)
  })

  it("refuses a token that a header cannot hold, and never repeats it", async () => {
    const res = await post("/gitlab", { accessToken: "glpat-one\nglpat-two" })
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain("as GitLab shows it")
    expect(text).not.toContain("glpat")
  })

  /** Two mirror sources that the old token could not read. The new one reads acme/web. */
  const seedUnreadableSources = async (connectionId: string, slug: string) => {
    const workspaceId = generateObjectId("ws")
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug,
        displayName: slug,
        workspaceRepositoryUrl: `https://github.com/acme/${slug}`,
        desiredDefaultBranch: "main",
        desiredSha: "a".repeat(40),
      }),
    )
    const row = (project: string) => ({
      sourceKey: `sources/gitlab/${project.replace("/", "-")}.md`,
      provider: "gitlab" as const,
      connectionId,
      scope: { projects: [project] },
      status: "out_of_access" as const,
      statusDetail: "Reconnect GitLab",
    })
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: [row("acme/web"), row("acme/gone")],
    })
    mswServer.use(
      http.post("https://gitlab.com/api/graphql", () =>
        HttpResponse.json({
          data: {
            projects: {
              nodes: [
                {
                  fullPath: "acme/web",
                  mergeRequestsEnabled: true,
                  userPermissions: { readMergeRequest: true },
                },
              ],
            },
          },
        }),
      ),
    )

    return {
      workspaceId,
      statuses: async () =>
        (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })).map(
          (source) => [source.sourceKey, source.status],
        ),
    }
  }

  it("syncs a mirror source again after a reconnect, when the old token could not read it", async () => {
    const connectionId = await connect()
    const { statuses } = await seedUnreadableSources(connectionId, "gl-resume")

    const res = await post("/gitlab", { accessToken: GOOD_TOKEN, connectionId })

    expect(res.status).toBe(200)
    expect(await statuses()).toEqual([
      ["sources/gitlab/acme-gone.md", "out_of_access"],
      ["sources/gitlab/acme-web.md", "ok"],
    ])
    const { rows: runs } = await getSystemDb().execute(
      sql`select 1 from openworkflow.workflow_runs where workflow_name = 'workspace-sources-sync' and input->>'connectionId' = ${connectionId}`,
    )
    expect(runs).toHaveLength(1)
  })

  it("gives a mirror source its place under the source limit at a reconnect", async () => {
    const connectionId = await connect()
    const { workspaceId, statuses } = await seedUnreadableSources(
      connectionId,
      "gl-limit",
    )
    await turnBillingOn(seed.orgId)
    // The source of the test before holds one place.
    await storeOrganizationPlan(seed.orgId, {
      ref: null,
      plan: { name: "Blue", sourceLimit: 2, state: "active" },
      asOf: new Date(),
    })

    const res = await post("/gitlab", { accessToken: GOOD_TOKEN, connectionId })

    await setOrgFeature(seed.orgId, "billing", "off")
    expect(res.status).toBe(200)
    // The projection that the reconnect starts gives the source its place.
    expect(await statuses()).toEqual([
      ["sources/gitlab/acme-gone.md", "out_of_access"],
      ["sources/gitlab/acme-web.md", "over_limit"],
    ])
    const { rows: runs } = await getSystemDb().execute(
      sql`select 1 from openworkflow.workflow_runs where workflow_name = 'workspace-hydrate' and input->>'orgId' = ${seed.orgId} and input::text like ${`%${workspaceId}%`}`,
    )
    expect(runs).toHaveLength(1)
  })

  it("keeps the signing token of each webhook, also after a reconnect", async () => {
    const connectionId = await connect()
    const tokens = [1, 2].map(
      (byte) => `whsec_${Buffer.alloc(32, byte).toString("base64")}`,
    )
    const bad = await post("/gitlab/signing-tokens", {
      connectionId,
      path: "acme",
      signingToken: "my-secret",
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({
      error: "Paste the signing token of the webhook. It starts with whsec_.",
    })
    for (const [index, signingToken] of tokens.entries())
      expect(
        (
          await post("/gitlab/signing-tokens", {
            connectionId,
            path: `https://gitlab.com/groups/Acme/team-${index}/`,
            signingToken,
          })
        ).status,
      ).toBe(204)

    const stored = (await rows()).find((row) => row.id === connectionId)
    await markGitlabConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      accessTokenEnc: String(stored?.config.accessTokenEnc),
    })
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "revoked",
    })
    expect(
      (await post("/gitlab", { accessToken: GOOD_TOKEN, connectionId })).status,
    ).toBe(200)
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "installed",
      webhookConfigured: true,
    })
    expect(await getGitlabWebhookTarget(connectionId, env)).toEqual({
      orgId: seed.orgId,
      signingTokens: tokens.map((token, index) => ({
        path: `acme/team-${index}`,
        token,
      })),
    })
  })

  it("replaces the signing token of the same path, and keeps the ones of other paths", async () => {
    const connectionId = await connect()
    const [old, fresh] = [3, 4].map(
      (byte) => `whsec_${Buffer.alloc(32, byte).toString("base64")}`,
    )
    for (const [path, signingToken] of [
      ["acme/web", old],
      ["acme/api", old],
      ["Acme/Web", fresh],
    ])
      expect(
        (
          await post("/gitlab/signing-tokens", {
            connectionId,
            path,
            signingToken,
          })
        ).status,
      ).toBe(204)
    const refused = await post("/gitlab/signing-tokens", {
      connectionId,
      path: "https://git.example.org/acme",
      signingToken: fresh,
    })
    expect(refused.status).toBe(400)
    expect(await getGitlabWebhookTarget(connectionId, env)).toMatchObject({
      signingTokens: [
        { path: "acme/api", token: old },
        { path: "acme/web", token: fresh },
      ],
    })
  })

  it("reads a failed GitLab repository again after a connect, and no other one", async () => {
    const [failed, ready, elsewhere] = await withOrgDbContext(
      seed.orgId,
      (db) =>
        db
          .insert(repositories)
          .values(
            (
              [
                ["https://gitlab.com/acme/private", "failed"],
                ["https://gitlab.com/acme/public", "ready"],
                ["https://git.example.org/acme/web", "failed"],
              ] as const
            ).map(([gitUrl, indexingStatus]) => ({
              id: generateObjectId("repo"),
              orgId: seed.orgId,
              name: gitUrl,
              gitUrl,
              indexingStatus,
            })),
          )
          .returning({ id: repositories.id }),
    )
    await connect()
    const runs = await getSystemDb().execute(
      sql`select distinct input->>'repositoryId' as id from openworkflow.workflow_runs where workflow_name = 'repository-ingestion-orchestrator' and input->>'orgId' = ${seed.orgId}`,
    )
    const started = runs.rows.map((row) => (row as { id: string }).id)
    expect(started).toEqual([failed?.id])
    expect(started).not.toContain(ready?.id)
    expect(started).not.toContain(elsewhere?.id)
  })

  it("lists the projects and groups of the token, page by page, and marks a refused token", async () => {
    const connectionId = await connect()
    const page = (request: Request) =>
      Number(new URL(request.url).searchParams.get("page") ?? "1")
    mswServer.use(
      http.get(`${API}/projects`, ({ request }) =>
        HttpResponse.json(
          Array.from({ length: page(request) === 1 ? 100 : 1 }, (_, index) => ({
            path_with_namespace: `acme/platform/p${page(request)}-${index}`,
          })),
        ),
      ),
      http.get(`${API}/groups`, () =>
        HttpResponse.json([{ full_path: "acme/platform" }]),
      ),
    )
    const catalog = (who = seed) =>
      requestAs(who, `/gitlab/catalog?connectionId=${connectionId}`)
    const body = (await (await catalog()).json()) as {
      projects: string[]
      groups: string[]
    }
    expect(body.projects).toHaveLength(101)
    expect(body.projects.at(-1)).toBe("acme/platform/p2-0")
    expect(body.groups).toEqual(["acme/platform"])
    expect((await catalog(otherSeed)).status).toBe(404)

    mswServer.use(
      http.get(`${API}/projects`, () => HttpResponse.json({}, { status: 401 })),
    )
    expect((await catalog()).status).toBe(400)
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "revoked",
    })
  })

  it("keeps the connection of one organization out of the reach of another one", async () => {
    const connectionId = await connect()
    const config = async () =>
      (await rows()).find((row) => row.id === connectionId)?.config
    const before = await config()
    const query = `?connectionId=${connectionId}`
    for (const res of [
      await status(connectionId, otherSeed),
      await post(
        "/gitlab",
        { accessToken: GOOD_TOKEN, connectionId },
        otherSeed,
      ),
      await post(
        "/gitlab/signing-tokens",
        {
          connectionId,
          path: "acme",
          signingToken: `whsec_${Buffer.alloc(32).toString("base64")}`,
        },
        otherSeed,
      ),
      await requestAs(otherSeed, `/gitlab${query}`, { method: "DELETE" }),
    ])
      expect(res.status).toBe(404)
    expect(await config()).toEqual(before)
  })

  it("removes a connection and its directory row, and refuses a member", async () => {
    const connectionId = await connect()
    const remove = () =>
      requestAs(seed, `/gitlab?connectionId=${connectionId}`, {
        method: "DELETE",
      })
    const setRole = (role: string) =>
      getSystemDb()
        .update(members)
        .set({ role })
        .where(
          and(
            eq(members.organizationId, seed.orgId),
            eq(members.userId, seed.userId),
          ),
        )
    await setRole("member")
    expect((await remove()).status).toBe(403)
    expect((await status(connectionId)).status).toBe(403)
    await setRole("owner")
    expect((await remove()).status).toBe(204)
    expect((await status(connectionId)).status).toBe(404)
    expect(await getGitlabWebhookTarget(connectionId, env)).toBeUndefined()
  })
})
