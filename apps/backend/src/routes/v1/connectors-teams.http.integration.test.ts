import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { setupServer } from "msw/node"
import { BackendPostgres } from "openworkflow/postgres"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../db/client.js"
import { members, sessions } from "../../db/schema/auth.js"
import {
  connectionDirectory,
  connections,
} from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import {
  fakeTeams,
  OPS_TEAM,
  OTHER_TENANT,
  PLANS,
  SECRET_CHANNEL,
  SHOP_TEAM,
  SHOP_THREAD_ID,
  TEAMS_ENV,
  TENANT,
} from "../../test/teams.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time. The OpenWorkflow client reads its namespace on import.
const namespaceId = vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  const id = `teams_http_${Date.now()}_${Math.random().toString(36).slice(2)}`
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", id)
  return id
})

let fake: Awaited<ReturnType<typeof fakeTeams>>
const server = setupServer()

describe("Microsoft Teams connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  let backend: BackendPostgres
  const baseEnv = process.env as Record<string, string | undefined>
  const env = parseEnv({
    ...baseEnv,
    ...TEAMS_ENV,
  })
  // The Entra app of another connector, and no bot.
  const envWithoutBot = parseEnv({
    ...baseEnv,
    ...TEAMS_ENV,
    MICROSOFT_TEAMS_BOT_TENANT_ID: "",
  })

  function createApp(appEnv = env) {
    const app = new OpenAPIHono<AppEnv>()
    app.use(contextStorage())
    app.use(evlog())
    app.use(withTestRequestLogger)
    app.use("*", async (c, next) => {
      c.set("env", appEnv)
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
    return app
  }

  const request = (
    path: string,
    init: RequestInit = {},
    as: SeededOrg = seed,
    appEnv = env,
  ) =>
    createApp(appEnv).request(
      `http://backend.test/${as.orgSlug}/api/v1/connectors${path}`,
      { ...init, headers: { cookie: as.cookie, ...init.headers } },
    )

  /** Starts the flow, and gives the state and the PKCE cookie. */
  async function start(connectionId?: string, appEnv = env, as = seed) {
    const res = await request(
      `/teams/oauth/start${connectionId ? `?connectionId=${connectionId}` : ""}`,
      {},
      as,
      appEnv,
    )
    expect(res.status).toBe(200)
    const url = new URL(
      ((await res.json()) as { authorizationUrl: string }).authorizationUrl,
    )
    return {
      url,
      state: url.searchParams.get("state") ?? "",
      cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
    }
  }

  const callback = (
    flow: { state: string; cookie: string },
    query: Record<string, string> = { code: "code-1" },
    as = seed,
    appEnv = env,
  ) =>
    createApp(appEnv).request(
      `http://backend.test/api/v1/integrations/teams/callback?${new URLSearchParams({ ...query, state: flow.state })}`,
      { headers: { cookie: `${as.cookie}; ${flow.cookie}` } },
    )

  const rows = (as = seed) =>
    withOrgDbContext(as.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, as.orgId)),
    )

  async function connected(as = seed) {
    const res = await callback(await start(undefined, env, as), undefined, as)
    expect(res.status).toBe(200)
    const [row] = await rows(as)
    if (!row) throw new Error("no connection")
    return row.id
  }

  const revoke = (connectionId: string) =>
    withOrgDbContext(seed.orgId, async (db) => {
      const [row] = await db
        .select()
        .from(connections)
        .where(eq(connections.id, connectionId))
      await db
        .update(connections)
        .set({ config: { ...row?.config, status: "revoked" } })
        .where(eq(connections.id, connectionId))
    })

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    server.listen({ onUnhandledFrame: "bypass" })
    seed = await seedOrg()
    otherSeed = await seedOrg()
    backend = await BackendPostgres.connect(process.env.DATABASE_URL, {
      runMigrations: false,
      namespaceId,
    })
  })
  beforeEach(async () => {
    fake = await fakeTeams()
    server.resetHandlers(...fake.handlers)
  })
  afterEach(async () => {
    for (const { orgId } of [seed, otherSeed]) {
      await withOrgDbContext(orgId, (db) =>
        db.delete(connections).where(eq(connections.orgId, orgId)),
      )
      await getSystemDb()
        .delete(connectionDirectory)
        .where(eq(connectionDirectory.orgId, orgId))
    }
  })
  afterAll(async () => {
    server.close()
    await backend?.stop()
    for (const cleaned of [otherSeed, seed]) {
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      if (cleaned) await cleanupSeededOrg(cleaned)
    }
    vi.unstubAllEnvs()
  })

  const bind = (connectionId: string, teamId = SHOP_TEAM, as = seed) =>
    request(
      "/teams/teams",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, teamId }),
      },
      as,
    )

  it("connects an account with the smallest access, and stores and shows no token", async () => {
    const flow = await start()
    expect(flow.url.searchParams.get("scope")).toBe(
      "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Team.ReadBasic.All https://graph.microsoft.com/Channel.ReadBasic.All openid profile offline_access",
    )

    const page = await (await callback(flow)).text()

    const [row] = await rows()
    expect(page).toContain(row?.id)
    // The tenant comes from the token of Microsoft. No team is bound yet.
    expect(row?.config).toMatchObject({ tenantId: TENANT, status: "installed" })
    expect(row?.config).not.toHaveProperty("teams")
    const list = await (await request("")).text()
    expect(JSON.parse(list).items).toMatchObject([
      { id: row?.id, status: "connected" },
    ])
    for (const text of [page, list, JSON.stringify(row?.config)])
      expect(text).not.toMatch(/secret-|robin@example/)
  })

  it("binds a team of its owner, and lists the channels that the person can open", async () => {
    const connectionId = await connected()
    const query = `?connectionId=${connectionId}`
    const teams = async () =>
      (await request(`/teams/teams${query}`)).json() as Promise<unknown>
    expect(await teams()).toEqual({
      teams: [{ id: SHOP_TEAM, name: "Web Shop", isBound: false }],
    })
    const channels = `/teams/channels${query}&teamId=${SHOP_TEAM}`
    // Only a bound team shows its channels.
    expect((await request(channels)).status).toBe(404)

    expect((await bind(connectionId)).status).toBe(204)

    expect(await teams()).toEqual({
      teams: [{ id: SHOP_TEAM, name: "Web Shop", isBound: true }],
    })
    fake.state.channels.push({
      id: SECRET_CHANNEL,
      displayName: "Old",
      isArchived: true,
    })
    expect(await (await request(channels)).json()).toEqual({
      channels: [
        { id: SHOP_THREAD_ID, name: "General", isPrivate: false },
        { id: PLANS, name: "Plans", isPrivate: false },
      ],
    })
    const [directory] = await getSystemDb()
      .select()
      .from(connectionDirectory)
      .where(eq(connectionDirectory.connectionId, connectionId))
    expect(directory?.microsoftTeamKeys).toEqual([
      `${TENANT}/${SHOP_THREAD_ID}`,
    ])
  })

  it("refuses a member of the team who does not own it", async () => {
    const connectionId = await connected()
    fake.state.owned = []

    expect(
      await (await request(`/teams/teams?connectionId=${connectionId}`)).json(),
    ).toEqual({ teams: [] })
    // A made request with the id of the team gets the same answer.
    for (const teamId of [SHOP_TEAM, OPS_TEAM]) {
      const res = await bind(connectionId, teamId)
      expect(res.status).toBe(403)
      expect(await res.text()).toContain("not an owner of this team")
    }
    expect((await rows())[0]?.config).not.toHaveProperty("teams")
  })

  it("moves a team to another organization only after the first one removes it", async () => {
    const first = await connected()
    const second = await connected(otherSeed)
    expect((await bind(first)).status).toBe(204)

    const refused = await bind(second, SHOP_TEAM, otherSeed)
    expect(refused.status).toBe(409)
    // The answer names no other organization.
    expect(await refused.text()).not.toMatch(
      new RegExp(`${seed.orgId}|${seed.orgSlug}|${first}`),
    )

    await request(`/teams?connectionId=${first}`, { method: "DELETE" })
    expect((await bind(second, SHOP_TEAM, otherSeed)).status).toBe(204)
  })

  it("keeps the bound teams in a reconnect with another person of the tenant", async () => {
    const connectionId = await connected()
    await bind(connectionId)
    await revoke(connectionId)
    fake.state.accountId = OPS_TEAM

    expect(await (await callback(await start(connectionId))).text()).toContain(
      connectionId,
    )

    expect((await rows())[0]?.config).toMatchObject({
      status: "installed",
      accountId: OPS_TEAM,
      teams: [{ id: SHOP_TEAM, threadId: SHOP_THREAD_ID, name: "Web Shop" }],
    })
  })

  it("refuses a reconnect with an account of another tenant", async () => {
    const connectionId = await connected()
    const before = await rows()
    fake.state.tenantId = OTHER_TENANT
    expect(await (await callback(await start(connectionId))).text()).toContain(
      "This connection is for another company",
    )
    expect(await rows()).toEqual(before)
  })

  it("wakes a source that waits for the team", async () => {
    const connectionId = await connected()
    const workspaceId = `ws_teams_${Date.now()}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "teams-bind",
        displayName: "teams-bind",
        workspaceRepositoryUrl: `https://github.com/acme/${workspaceId}.git`,
        desiredDefaultBranch: "main",
      }),
    )
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: [
        {
          sourceKey: "plans",
          provider: "teams",
          connectionId,
          scope: {
            teams: [
              {
                id: SHOP_TEAM,
                name: "Web Shop",
                channels: [{ id: PLANS, name: "Plans" }],
              },
            ],
          },
          status: "out_of_access",
          statusDetail: "The team is not connected",
        },
      ],
    })

    await bind(connectionId)

    expect(
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId }))[0]
        ?.status,
    ).toBe("ok")
  })

  it.each([
    [403, 400, "cannot open this in Microsoft Teams"],
    [500, 502, "does not answer now"],
    [429, 502, "limits the requests"],
  ])(
    "explains a %s of Microsoft, with no text of it",
    async (status, answer, message) => {
      const connectionId = await connected()
      fake.state.failures = [{ match: /ownedObjects/, status, times: 9 }]
      for (const res of [
        await request(`/teams/teams?connectionId=${connectionId}`),
        await bind(connectionId),
      ]) {
        expect(res.status).toBe(answer)
        const text = await res.text()
        expect(text).toContain(message)
        expect(text).not.toMatch(/private text|secret-/)
      }
    },
  )

  it("asks for a reconnect when Microsoft refuses the refresh", async () => {
    const connectionId = await connected()
    fake.state.accessToken = "ended"
    fake.state.refusal = "invalid_grant"
    const res = await request(`/teams/teams?connectionId=${connectionId}`)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("Reconnect Microsoft Teams")
    expect(JSON.parse(await (await request("")).text()).items).toMatchObject([
      { id: connectionId, status: "needs_reconnect" },
    ])
  })

  it("gives an admin of another org 404, and changes nothing", async () => {
    const connectionId = await connected()
    await bind(connectionId)
    const query = `?connectionId=${connectionId}`
    fake.state.requests.length = 0

    const answers = await Promise.all([
      request(`/teams/teams${query}`, {}, otherSeed),
      request(`/teams/channels${query}&teamId=${SHOP_TEAM}`, {}, otherSeed),
      bind(connectionId, SHOP_TEAM, otherSeed),
      request(`/teams/oauth/start${query}`, {}, otherSeed),
      request(`/teams${query}`, { method: "DELETE" }, otherSeed),
    ])

    expect(answers.map((res) => res.status)).toEqual([404, 404, 404, 404, 404])
    expect(fake.state.requests).toEqual([])
    expect(await rows()).toHaveLength(1)
  })

  it("needs an admin and a browser session for each route", async () => {
    const connectionId = await connected()
    const query = `?connectionId=${connectionId}`
    const all = (headers: Record<string, string> = {}) =>
      Promise.all([
        request("/teams/setup", { headers }),
        request(`/teams/teams${query}`, { headers }),
        request(`/teams/channels${query}&teamId=${SHOP_TEAM}`, { headers }),
        request("/teams/teams", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ connectionId, teamId: SHOP_TEAM }),
        }),
        request(`/teams${query}`, { method: "DELETE", headers }),
      ])
    const [session] = await getSystemDb()
      .select({ token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, seed.userId))
    const forbidden = [403, 403, 403, 403, 403]
    expect(
      (await all({ authorization: `Bearer ${session?.token}` })).map(
        (res) => res.status,
      ),
    ).toEqual(forbidden)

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
    try {
      expect((await all()).map((res) => res.status)).toEqual(forbidden)
    } finally {
      await setRole("owner")
    }
    expect((await rows())[0]?.config).not.toHaveProperty("teams")
  })

  it("says that the deployment has no bot, and still removes a connection", async () => {
    const connectionId = await connected()
    const without = (path: string, init?: RequestInit) =>
      request(path, init, seed, envWithoutBot)
    expect(await (await without("/teams/setup")).json()).toEqual({
      isConfigured: false,
    })
    expect((await without("/teams/oauth/start")).status).toBe(503)
    expect(
      (
        await without(`/teams?connectionId=${connectionId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204)
    expect(await rows()).toEqual([])
  })
})
