import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { evlog } from "evlog/hono"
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
  getBitbucketWebhookTarget,
  markBitbucketConnectionRevoked,
} from "../../models/bitbucket-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { githubCoverage } from "../../test/github-coverage.js"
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

const GOOD_TOKEN = "good-fixture-token"
const { fake, handlers } = bitbucketApi()
fake.tokens.set(GOOD_TOKEN, ["acme/web", "acme/api"])
useMswServer(...handlers, ...githubCoverage().handlers)

describe("Bitbucket connector routes (Postgres + msw)", () => {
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
    requestAs(who, `/bitbucket/status?connectionId=${connectionId}`)
  const connect = async () => {
    const res = await post("/bitbucket", {
      accessToken: GOOD_TOKEN,
      repository: "https://bitbucket.org/Acme/web/src/main/",
    })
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
      repository: "acme/web",
      webhookUrl: `${env.AUTH_BASE_URL}/api/v1/webhook/bitbucket/${connectionId}`,
      webhookConfigured: false,
    })
    const list = await requestAs(seed, "")
    const listed = await list.text()
    expect(listed).not.toContain(GOOD_TOKEN)
    // Each member reads this list, so it does not name the repository.
    expect(listed).toContain('"displayName":"acme"')
    expect(listed).not.toContain("acme/web")
  })

  it("gives the reason for a refused token or name, repeats no value, and saves nothing", async () => {
    const before = (await rows()).length
    for (const [body, reason] of [
      [
        { accessToken: "ended-token", repository: "acme/web" },
        "does not accept this access token",
      ],
      [
        { accessToken: GOOD_TOKEN, repository: "globex/web" },
        "cannot read globex/web",
      ],
      [
        { accessToken: GOOD_TOKEN, repository: "acme" },
        "Use the workspace and the repository",
      ],
      [
        { accessToken: "bad\u0007token", repository: "acme/web" },
        "Paste the access token",
      ],
    ] as const) {
      const res = await post("/bitbucket", body)
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toContain(reason)
      expect(text).not.toContain(body.accessToken)
    }
    expect(await rows()).toHaveLength(before)
  })

  it.each([
    ["https://bitbucket.org/acme/src/src/main/README.md", "acme/src"],
    ["https://bitbucket.org/Acme/web/pull-requests/?state=OPEN", "acme/web"],
    ["acme/src", "acme/src"],
  ])("reads the repository of %s", async (repository, name) => {
    fake.tokens.set("names-token", ["acme/src", "acme/web"])
    const res = await post("/bitbucket", {
      accessToken: "names-token",
      repository,
    })
    const { connectionId } = (await res.json()) as { connectionId: string }
    expect(await (await status(connectionId)).json()).toMatchObject({
      repository: name,
    })
  })

  it("takes the token out of a pasted clone URL, and does not store it", async () => {
    const res = await post("/bitbucket", {
      accessToken: GOOD_TOKEN,
      repository: "https://x-token-auth:in-the-url@bitbucket.org/acme/web.git",
    })
    expect(res.status).toBe(200)
    expect(JSON.stringify(await rows())).not.toContain("in-the-url")
  })

  it("replaces the webhook secret, and keeps it after a reconnect", async () => {
    const connectionId = await connect()
    const save = (secret: string) =>
      post("/bitbucket/webhook-secret", { connectionId, secret })
    expect((await save("short")).status).toBe(400)
    expect((await save("an-old-webhook-secret")).status).toBe(204)
    expect((await save("a-new-webhook-secret")).status).toBe(204)
    expect(JSON.stringify(await rows())).not.toContain("webhook-secret")

    const stored = (await rows()).find((row) => row.id === connectionId)
    await markBitbucketConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      accessTokenEnc: String(stored?.config.accessTokenEnc),
    })
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "revoked",
    })
    expect(
      (
        await post("/bitbucket", {
          accessToken: GOOD_TOKEN,
          repository: "acme/web",
          connectionId,
        })
      ).status,
    ).toBe(200)
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "installed",
      webhookConfigured: true,
    })
    expect(await getBitbucketWebhookTarget(connectionId, env)).toEqual({
      orgId: seed.orgId,
      webhookSecret: "a-new-webhook-secret",
    })
  })

  it("counts the requests of the token check, and sends none when the hour is used up", async () => {
    const connectionId = await connect()
    const requests = async () => {
      const row = (await rows()).find(({ id }) => id === connectionId)
      const counts = (row?.config.requests ?? []) as { count: number }[]
      return counts.reduce((sum, { count }) => sum + count, 0)
    }
    const reconnect = () =>
      post("/bitbucket", {
        accessToken: GOOD_TOKEN,
        repository: "acme/web",
        connectionId,
      })
    expect(await requests()).toBe(2)
    expect((await reconnect()).status).toBe(200)
    expect(await requests()).toBe(4)

    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({
          config: sql`${connections.config} || ${JSON.stringify({
            requests: [{ at: new Date().toISOString(), count: 599 }],
          })}::jsonb`,
        })
        .where(eq(connections.id, connectionId)),
    )
    fake.requests.length = 0
    for (const sent of [["branches acme/web"], []]) {
      const res = await reconnect()
      expect(res.status).toBe(400)
      expect(await res.text()).toContain("no request left")
      expect(fake.requests.splice(0)).toEqual(sent)
    }
    expect(await requests()).toBe(600)
  })

  it("reads a failed repository and an unreadable source again after a reconnect", async () => {
    const connectionId = await connect()
    const failed = generateObjectId("repo")
    const workspaceId = generateObjectId("ws")
    const githubConnectionId = generateObjectId("con")
    const workspaceUrl = "https://github.com/acme/bb-resume"
    await withOrgDbContext(seed.orgId, async (db) => {
      await db.insert(repositories).values({
        id: failed,
        orgId: seed.orgId,
        name: "web",
        gitUrl: "https://bitbucket.org/acme/web",
        indexingStatus: "failed",
      })
      await db.insert(connections).values({
        id: githubConnectionId,
        orgId: seed.orgId,
        type: "github",
        config: {
          installationId: 1,
          ingestAllRepositories: false,
          includeFutureRepos: false,
        },
      })
      await db.insert(repositories).values({
        id: generateObjectId("repo"),
        orgId: seed.orgId,
        name: "bb-resume",
        gitUrl: workspaceUrl,
        githubConnectionId,
      })
      await db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "bb-resume",
        displayName: "bb-resume",
        workspaceRepositoryUrl: workspaceUrl,
        activeProjectionUrl: workspaceUrl,
        activeProjectionSha: "a".repeat(40),
        desiredDefaultBranch: "main",
        desiredSha: "a".repeat(40),
      })
    })
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: ["acme/web", "globex/gone"].map((name) => ({
        sourceKey: `sources/bitbucket/${name.replace("/", "-")}.md`,
        provider: "bitbucket" as const,
        connectionId,
        scope: { repositories: [name] },
        status: "out_of_access" as const,
        statusDetail: "Reconnect Bitbucket",
      })),
    })
    const res = await post("/bitbucket", {
      accessToken: GOOD_TOKEN,
      repository: "acme/web",
      connectionId,
    })
    expect(res.status).toBe(200)
    expect(
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId })).map(
        (source) => [source.sourceKey, source.status],
      ),
    ).toEqual([
      ["sources/bitbucket/acme-web.md", "ok"],
      ["sources/bitbucket/globex-gone.md", "out_of_access"],
    ])
    const { rows: runs } = await getSystemDb().execute(
      sql`select workflow_name as name from openworkflow.workflow_runs where input->>'connectionId' = ${connectionId} or input->>'repositoryId' = ${failed}`,
    )
    expect(runs.map((run) => run.name).sort()).toEqual([
      "repository-ingestion-orchestrator",
      "workspace-sources-sync",
    ])
  })

  it("lists the repositories of the token, and marks a refused token", async () => {
    const connectionId = await connect()
    const catalog = () =>
      requestAs(seed, `/bitbucket/catalog?connectionId=${connectionId}`)
    expect(await (await catalog()).json()).toEqual({
      repositories: ["acme/web", "acme/api"],
    })
    fake.left = 0
    const limited = await catalog()
    expect(limited.status).toBe(400)
    expect(await limited.text()).toContain("no more requests in this hour")
    fake.left = Number.POSITIVE_INFINITY
    fake.tokens.delete(GOOD_TOKEN)
    expect((await catalog()).status).toBe(400)
    fake.tokens.set(GOOD_TOKEN, ["acme/web", "acme/api"])
    expect(await (await status(connectionId)).json()).toMatchObject({
      status: "revoked",
    })
  })

  it("keeps the connection of one organization out of the reach of another one", async () => {
    const connectionId = await connect()
    const before = (await rows()).find((row) => row.id === connectionId)
    expect((await status(connectionId, otherSeed)).status).toBe(404)
    for (const res of [
      await requestAs(
        otherSeed,
        `/bitbucket/catalog?connectionId=${connectionId}`,
      ),
      await requestAs(otherSeed, `/bitbucket?connectionId=${connectionId}`, {
        method: "DELETE",
      }),
      await post(
        "/bitbucket",
        { accessToken: GOOD_TOKEN, repository: "acme/web", connectionId },
        otherSeed,
      ),
      await post(
        "/bitbucket/webhook-secret",
        { connectionId, secret: "a-foreign-webhook-secret" },
        otherSeed,
      ),
    ])
      expect(res.status).toBe(404)
    expect((await rows()).find((row) => row.id === connectionId)).toEqual(
      before,
    )
  })

  it("removes a connection and its directory row, and refuses a member", async () => {
    const connectionId = await connect()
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
    const remove = () =>
      requestAs(seed, `/bitbucket?connectionId=${connectionId}`, {
        method: "DELETE",
      })
    await setRole("member")
    expect((await remove()).status).toBe(403)
    await setRole("owner")
    expect((await remove()).status).toBe(204)
    expect((await status(connectionId)).status).toBe(404)
    expect(
      await getSystemDb()
        .select()
        .from(connectionDirectory)
        .where(eq(connectionDirectory.connectionId, connectionId)),
    ).toEqual([])
  })
})
