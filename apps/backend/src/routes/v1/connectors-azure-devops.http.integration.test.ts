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
import { connectorOAuthState } from "../../services/connectors/oauth/state.js"
import {
  APP,
  ENTRA_CLIENT_ID,
  fakeAzureDevOps,
  OTHER_TENANT,
  SHOP,
  TENANT,
  WIKI,
} from "../../test/azure-devops.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time. The OpenWorkflow client reads its namespace on import.
const namespaceId = vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  const id = `ado_http_${Date.now()}_${Math.random().toString(36).slice(2)}`
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", id)
  return id
})

let fake = fakeAzureDevOps()
const server = setupServer()

describe("Azure DevOps connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  let backend: BackendPostgres
  const baseEnv = process.env as Record<string, string | undefined>
  const env = parseEnv({
    ...baseEnv,
    MICROSOFT_ENTRA_CLIENT_ID: ENTRA_CLIENT_ID,
    MICROSOFT_ENTRA_CLIENT_SECRET: "secret-client",
  })
  const envWithoutApp = parseEnv({ ...baseEnv, MICROSOFT_ENTRA_CLIENT_ID: "" })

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
  async function start(connectionId?: string, appEnv = env) {
    const res = await request(
      `/azure-devops/oauth/start${connectionId ? `?connectionId=${connectionId}` : ""}`,
      {},
      seed,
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
      `http://backend.test/api/v1/integrations/azure-devops/callback?${new URLSearchParams({ ...query, state: flow.state })}`,
      { headers: { cookie: `${as.cookie}; ${flow.cookie}` } },
    )

  const rows = (as = seed) =>
    withOrgDbContext(as.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, as.orgId)),
    )

  async function connected() {
    const res = await callback(await start())
    expect(res.status).toBe(200)
    const [row] = await rows()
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
  beforeEach(() => {
    fake = fakeAzureDevOps()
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

  it("connects an account, and stores and shows no token", async () => {
    const flow = await start()
    expect(`${flow.url.origin}${flow.url.pathname}`).toBe(
      "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    )
    expect(flow.url.searchParams.get("scope")).toBe(
      "499b84ac-1321-427f-aa17-267ca6975798/vso.work 499b84ac-1321-427f-aa17-267ca6975798/vso.wiki 499b84ac-1321-427f-aa17-267ca6975798/vso.profile openid profile offline_access",
    )

    const res = await callback(flow)
    const page = await res.text()

    expect(res.status).toBe(200)
    const [row] = await rows()
    expect(page).toContain(row?.id)
    expect(row?.config).toMatchObject({
      tenantId: TENANT,
      accountName: "Robin Lee [email removed]",
      status: "installed",
    })
    const list = await (await request("")).text()
    expect(JSON.parse(list).items).toMatchObject([
      { id: row?.id, status: "connected" },
    ])
    for (const text of [page, list, JSON.stringify(row?.config)])
      expect(text).not.toMatch(/secret-|robin@example/)
    // The code goes to Microsoft with the verifier of this browser.
    expect(fake.state.tokenRequests[0]?.body.get("code_verifier")).toBeTruthy()
  })

  it.each([
    [
      "refuses the consent",
      { error: "access_denied", error_description: "AADSTS65004: declined" },
      "You did not give ctxpipe access to Azure DevOps",
    ],
    [
      "needs the approval of an admin",
      { error: "access_denied", error_description: "AADSTS90094: grant" },
      "Ask a Microsoft Entra admin to approve it",
    ],
    [
      "meets another error, whose text stays out of the page",
      { error: "server_error", error_description: "robin@example.com" },
      "Microsoft did not complete the sign-in",
    ],
  ])("saves nothing when the person %s", async (_, query, message) => {
    const page = await (await callback(await start(), query)).text()

    expect(page).toContain(message)
    expect(page).not.toMatch(/AADSTS|robin@example/)
    expect(fake.state.tokenRequests).toEqual([])
    expect(await rows()).toEqual([])
  })

  it("saves nothing when Microsoft gives less access", async () => {
    fake.state.scope = "499b84ac-1321-427f-aa17-267ca6975798/vso.work"

    const page = await (await callback(await start())).text()

    expect(page).toContain("Missing: vso.wiki, vso.profile")
    expect(await rows()).toEqual([])
  })

  it("refuses a callback of another person, another browser or another provider", async () => {
    const flow = await start()
    const drive = connectorOAuthState("google-drive").create({
      authSecret: env.AUTH_SECRET,
      orgId: seed.orgId,
      orgSlug: seed.orgSlug,
      userId: seed.userId,
    })

    const answers = await Promise.all([
      // Another person opens the callback link.
      callback(flow, undefined, otherSeed),
      // The same person, but not the browser that started the flow.
      callback({ ...flow, cookie: "" }),
      callback({ ...flow, cookie: (await start()).cookie }),
      callback({ ...flow, state: drive.state }),
      callback({ ...flow, state: `${flow.state}x` }),
    ])

    expect(answers.map((res) => res.status)).toEqual([400, 400, 400, 400, 400])
    expect(fake.state.tokenRequests).toEqual([])
    expect(await rows()).toEqual([])
    expect(await rows(otherSeed)).toEqual([])
  })

  it("refuses the callback of a person who is no admin any more", async () => {
    const flow = await start()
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
      expect(await (await callback(flow)).text()).toContain(
        "You no longer have permission",
      )
      expect((await request("/azure-devops/setup")).status).toBe(403)
    } finally {
      await setRole("owner")
    }
    expect(await rows()).toEqual([])
  })

  it("reconnects with another person of the tenant, and starts a sync at once", async () => {
    const connectionId = await connected()
    await revoke(connectionId)
    const workspaceId = `ws_ado_${Date.now()}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "ado-reconnect",
        displayName: "ado-reconnect",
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
          sourceKey: "boards",
          provider: "azure-devops",
          connectionId,
          scope: {
            organization: "acme",
            projects: [{ id: SHOP, name: "Web Shop", include: ["wiki"] }],
          },
          status: "out_of_access",
          statusDetail: "Lost",
        },
      ],
    })
    fake.state.accountId = WIKI

    const page = await (await callback(await start(connectionId))).text()

    expect(page).toContain(connectionId)
    const [row, ...others] = await rows()
    expect(others).toEqual([])
    expect(row?.config).toMatchObject({ status: "installed", accountId: WIKI })
    const syncs = (await backend.listWorkflowRuns({ limit: 1000 })).data.filter(
      (run) =>
        run.workflowName === "workspace-sources-sync" &&
        (run.input as { connectionId?: string }).connectionId === connectionId,
    )
    expect(syncs).toHaveLength(1)
    expect(
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId }))[0]
        ?.status,
    ).toBe("ok")
  })

  it("refuses a reconnect with an account of another tenant", async () => {
    const connectionId = await connected()
    const [before] = await rows()
    fake.state.tenantId = OTHER_TENANT

    const page = await (await callback(await start(connectionId))).text()

    expect(page).toContain("This connection is for another company")
    expect(await rows()).toEqual([before])
  })

  it("lets only the tenant of the deployment connect, when it has one", async () => {
    const tenantEnv = { ...env, MICROSOFT_ENTRA_TENANT_ID: TENANT }
    const flow = await start(undefined, tenantEnv)
    expect(flow.url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`)
    fake.state.tenantId = OTHER_TENANT

    const page = await (await callback(flow, undefined, seed, tenantEnv)).text()

    expect(page).toContain("Azure DevOps could not be connected")
    expect(await rows()).toEqual([])
  })

  it("lists the organizations and all projects", async () => {
    const connectionId = await connected()
    for (let index = 0; index < 150; index += 1)
      fake.state.projects.set(
        `11111111-2222-4333-8444-${String(index + 100).padStart(12, "0")}`,
        `Zone ${index}`,
      )

    const organizations = await request(
      `/azure-devops/organizations?connectionId=${connectionId}`,
    )
    const projects = await request(
      `/azure-devops/projects?connectionId=${connectionId}&organization=acme`,
    )

    expect(await organizations.json()).toEqual({ organizations: ["acme"] })
    const list = (await projects.json()) as { projects: unknown[] }
    expect(list.projects).toHaveLength(152)
    expect(list.projects[0]).toEqual({ id: APP, name: "Mobile App" })
  })

  it("sends no request for an organization name that is not a name", async () => {
    const connectionId = await connected()
    fake.state.requests.length = 0
    for (const name of ["..", "a/b", "evil.example", "acme%2F.."])
      expect(
        (
          await request(
            `/azure-devops/projects?connectionId=${connectionId}&organization=${encodeURIComponent(name)}`,
          )
        ).status,
      ).toBe(400)
    expect(fake.state.requests).toEqual([])
  })

  it.each([
    [401, 400, "cannot open the organization acme"],
    [503, 502, "does not answer now"],
    [429, 502, "limits the requests"],
  ])(
    "explains a %s of Azure DevOps, with no text of it",
    async (status, answer, message) => {
      const connectionId = await connected()
      fake.state.failures = [{ match: /projects/, status }]

      const res = await request(
        `/azure-devops/projects?connectionId=${connectionId}&organization=acme`,
      )

      expect(res.status).toBe(answer)
      const text = await res.text()
      expect(text).toContain(message)
      expect(text).not.toMatch(/TF000|robin@example/)
    },
  )

  it("asks for a reconnect when Microsoft refuses the refresh", async () => {
    const connectionId = await connected()
    fake.state.accessToken = "ended"
    fake.state.refusal = "interaction_required"

    const res = await request(
      `/azure-devops/organizations?connectionId=${connectionId}`,
    )

    expect(res.status).toBe(400)
    expect(await res.text()).toContain("Reconnect Azure DevOps")
    expect(JSON.parse(await (await request("")).text()).items).toMatchObject([
      { id: connectionId, status: "needs_reconnect" },
    ])
  })

  it("does not accept a bearer token of the ctxpipe API, and gives no Microsoft token", async () => {
    const connectionId = await connected()
    const flow = await start()
    const [session] = await getSystemDb()
      .select({ token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, seed.userId))
    const headers = { authorization: `Bearer ${session?.token}` }

    const answers = [
      ...(await Promise.all(
        [
          "setup",
          "oauth/start",
          `organizations?connectionId=${connectionId}`,
          `projects?connectionId=${connectionId}&organization=acme`,
        ].map((path) => request(`/azure-devops/${path}`, { headers })),
      )),
      await request(`/azure-devops?connectionId=${connectionId}`, {
        method: "DELETE",
        headers,
      }),
      await createApp().request(
        `http://backend.test/api/v1/integrations/azure-devops/callback?code=code-1&state=${flow.state}`,
        {
          headers: { ...headers, cookie: `${seed.cookie}; ${flow.cookie}` },
        },
      ),
    ]

    expect(answers.map((res) => res.status)).toEqual([
      403, 403, 403, 403, 403, 403,
    ])
    for (const res of answers) expect(await res.text()).not.toMatch(/secret-/)
    expect(await rows()).toHaveLength(1)
  })

  it("gives an admin of another org 404, and changes nothing", async () => {
    const connectionId = await connected()
    const query = `?connectionId=${connectionId}`
    fake.state.requests.length = 0

    const answers = await Promise.all([
      request(`/azure-devops/organizations${query}`, {}, otherSeed),
      request(
        `/azure-devops/projects${query}&organization=acme`,
        {},
        otherSeed,
      ),
      request(`/azure-devops/oauth/start${query}`, {}, otherSeed),
      request(`/azure-devops${query}`, { method: "DELETE" }, otherSeed),
    ])

    expect(answers.map((res) => res.status)).toEqual([404, 404, 404, 404])
    expect(fake.state.requests).toEqual([])
    expect(await rows()).toHaveLength(1)
  })

  it("says that the deployment has no Entra app, and still removes a connection", async () => {
    const connectionId = await connected()
    const without = (path: string, init?: RequestInit) =>
      request(path, init, seed, envWithoutApp)

    expect(await (await without("/azure-devops/setup")).json()).toEqual({
      isConfigured: false,
    })
    expect((await without("/azure-devops/oauth/start")).status).toBe(503)
    expect(
      (
        await without(`/azure-devops?connectionId=${connectionId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204)
    expect(await rows()).toEqual([])
    expect(
      await getSystemDb()
        .select()
        .from(connectionDirectory)
        .where(eq(connectionDirectory.connectionId, connectionId)),
    ).toEqual([])
  })
})
