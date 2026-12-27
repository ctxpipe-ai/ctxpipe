import { OpenAPIHono } from "@hono/zod-openapi"
import { eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { setupServer } from "msw/node"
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
import {
  connectionDirectory,
  connections,
} from "../../db/schema/connections.js"
import { sharePointSourceScopeSchema } from "../../domain/workspace-sources/providers/sharepoint.js"
import { renderSourceFile } from "../../domain/workspace-sources/source-file-text.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import {
  fakeSharePoint,
  HANDBOOK,
  LIBRARY,
  SP_CLIENT_ID,
  SP_OTHER_TENANT,
  SP_TENANT,
} from "../../test/sharepoint.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time. The OpenWorkflow client reads its namespace on import.
vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", `sp_http_${Date.now()}`)
})

let fake = fakeSharePoint()
const server = setupServer()

describe("SharePoint connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  const baseEnv = process.env as Record<string, string | undefined>
  const env = parseEnv({
    ...baseEnv,
    MICROSOFT_ENTRA_CLIENT_ID: SP_CLIENT_ID,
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
  async function start(connectionId?: string) {
    const res = await request(
      `/sharepoint/oauth/start${connectionId ? `?connectionId=${connectionId}` : ""}`,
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
  ) =>
    createApp(env).request(
      `http://backend.test/api/v1/integrations/sharepoint/callback?${new URLSearchParams({ ...query, state: flow.state })}`,
      { headers: { cookie: `${seed.cookie}; ${flow.cookie}` } },
    )

  const rows = () =>
    withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )

  async function connected() {
    const res = await callback(await start())
    expect(res.status).toBe(200)
    const [row] = await rows()
    if (!row) throw new Error("no connection")
    return row.id
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    server.listen({ onUnhandledFrame: "bypass" })
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  beforeEach(() => {
    fake = fakeSharePoint()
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
    for (const cleaned of [otherSeed, seed]) {
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      if (cleaned) await cleanupSeededOrg(cleaned)
    }
    vi.unstubAllEnvs()
  })

  const siteOf = (
    connectionId: string,
    address = "https://acme.sharepoint.com/sites/handbook/SitePages/Home.aspx",
    as = seed,
  ) =>
    request(
      `/sharepoint/site?connectionId=${connectionId}&site=${encodeURIComponent(address)}`,
      {},
      as,
    )

  it("asks Microsoft only for selected sites, and stores and shows no token", async () => {
    const flow = await start()
    expect(flow.url.searchParams.get("scope")).toBe(
      "https://graph.microsoft.com/Sites.Selected openid profile offline_access",
    )

    const page = await (await callback(flow)).text()

    const [row] = await rows()
    expect(row).toMatchObject({
      type: "sharepoint",
      config: { tenantId: SP_TENANT, status: "installed" },
    })
    expect(page).toContain(row?.id)
    expect(page + JSON.stringify(row)).not.toMatch(/secret-|robin@example/)
  })

  it("takes the tenant from the sign-in, and never from the request", async () => {
    // Anybody can write a tenant in the URL of the callback.
    const query = { code: "code-1", tenant: SP_OTHER_TENANT }
    expect((await callback(await start(), query)).status).toBe(200)
    const [row] = await rows()
    expect(row?.config).toMatchObject({ tenantId: SP_TENANT })
    expect(JSON.stringify(row)).not.toContain(SP_OTHER_TENANT)

    // An account of another company cannot take the connection over.
    fake.state.tenantId = SP_OTHER_TENANT
    const page = await (await callback(await start(row?.id))).text()
    expect(page).toContain("This connection is for another company")
    expect(await rows()).toEqual([row])
  })

  it("saves nothing when Microsoft does not give the permission", async () => {
    fake.state.scope = "openid profile"
    expect(await (await callback(await start())).text()).toContain(
      "Missing: Sites.Selected",
    )
    expect(await rows()).toEqual([])
  })

  it("gives names without email addresses, and the source file has none", async () => {
    const connectionId = await connected()
    fake.state.sites.set(HANDBOOK, {
      name: "Team robin@example.com",
      path: "sites/handbook",
    })
    fake.state.libraries = [{ id: LIBRARY, name: "Files robin@example.com" }]
    fake.state.files.set("01SPECS00001", {
      name: "For robin@example.com",
      isFolder: true,
    })
    const read = async (path: string) =>
      (await request(`/sharepoint/${path}&connectionId=${connectionId}`)).json()
    const { site } = (await read(
      `site?site=${encodeURIComponent("https://acme.sharepoint.com/sites/handbook")}`,
    )) as { site: { id: string; name: string; libraries: unknown[] } }
    const { folders } = (await read(
      `folders?libraryId=${encodeURIComponent(LIBRARY)}`,
    )) as { folders: unknown[] }

    const file = renderSourceFile(
      {
        path: "sources/sharepoint/handbook.md",
        provider: "sharepoint",
        connectionId,
        scope: sharePointSourceScopeSchema.parse({
          sites: [
            {
              id: site.id,
              name: site.name,
              pages: true,
              libraries: [
                { ...(site.libraries[0] as object), folder: folders[0] },
              ],
            },
          ],
        }),
      },
      "",
    )
    expect(file).toContain("Team [email removed]")
    expect(file).not.toContain("@example")
  })

  it("finds a site by its address, with its libraries and folders", async () => {
    const connectionId = await connected()
    fake.state.files.set("01SPECS00001", { name: "Specs", isFolder: true })

    const site = await siteOf(connectionId)
    const folders = await request(
      `/sharepoint/folders?connectionId=${connectionId}&libraryId=${encodeURIComponent(LIBRARY)}`,
    )

    expect(await site.json()).toEqual({
      applicationId: SP_CLIENT_ID,
      site: {
        id: HANDBOOK,
        name: "Handbook",
        libraries: [{ id: LIBRARY, name: "Documents" }],
      },
    })
    expect(await folders.json()).toEqual({
      folders: [{ id: "01SPECS00001", name: "Specs" }],
    })
  })

  it("finds the site of a source by its id", async () => {
    const connectionId = await connected()
    expect(await (await siteOf(connectionId, HANDBOOK)).json()).toMatchObject({
      site: { id: HANDBOOK, name: "Handbook" },
    })
  })

  it("gives the application id for a site that nobody granted", async () => {
    const connectionId = await connected()
    fake.state.sites.clear()

    const res = await siteOf(connectionId)

    expect(await (await siteOf(connectionId, HANDBOOK)).json()).toEqual({
      applicationId: SP_CLIENT_ID,
      site: null,
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({
      applicationId: SP_CLIENT_ID,
      site: null,
    })
    expect(text).not.toMatch(/accessDenied|robin@example/)
  })

  it("sends no request for an address that is not a SharePoint site", async () => {
    const connectionId = await connected()
    fake.state.requests.length = 0
    for (const address of [
      "handbook",
      "https://evil.example/sites/handbook",
      "https://acme-my.sharepoint.com/personal/robin",
    ])
      expect((await siteOf(connectionId, address)).status).toBe(400)
    expect(
      (
        await request(
          `/sharepoint/folders?connectionId=${connectionId}&libraryId=..%2Fme`,
        )
      ).status,
    ).toBe(400)
    expect(fake.state.requests).toEqual([])
  })

  it.each([
    [503, "limits the requests"],
    [500, "does not answer now"],
  ])(
    "explains a %s of SharePoint, with no text of it",
    async (status, message) => {
      const connectionId = await connected()
      fake.state.failures = [{ match: /drives/, status }]
      const res = await siteOf(connectionId)
      expect(res.status).toBe(502)
      const text = await res.text()
      expect(text).toContain(message)
      expect(text).not.toContain("activityLimitReached")
    },
  )

  it("asks for a reconnect when Microsoft refuses the refresh", async () => {
    const connectionId = await connected()
    fake.state.accessToken = "ended"
    fake.state.refusal = "invalid_grant"

    expect(await (await siteOf(connectionId)).text()).toContain(
      "Reconnect SharePoint",
    )
    expect(JSON.parse(await (await request("")).text()).items).toMatchObject([
      { id: connectionId, status: "needs_reconnect" },
    ])
  })

  it("accepts no API key or bearer token", async () => {
    const connectionId = await connected()
    const headers = { authorization: "Bearer made-up" }
    for (const path of [
      "setup",
      `site?connectionId=${connectionId}&site=x`,
      `folders?connectionId=${connectionId}&libraryId=${LIBRARY}`,
    ])
      expect((await request(`/sharepoint/${path}`, { headers })).status).toBe(
        403,
      )
  })

  it("gives an admin of another org 404, and changes nothing", async () => {
    const connectionId = await connected()
    fake.state.requests.length = 0
    const answers = await Promise.all([
      siteOf(connectionId, undefined, otherSeed),
      request(
        `/sharepoint/folders?connectionId=${connectionId}&libraryId=${encodeURIComponent(LIBRARY)}`,
        {},
        otherSeed,
      ),
      request(
        `/sharepoint/oauth/start?connectionId=${connectionId}`,
        {},
        otherSeed,
      ),
      request(
        `/sharepoint?connectionId=${connectionId}`,
        { method: "DELETE" },
        otherSeed,
      ),
      // The routes of another Microsoft connector do not take it either.
      request(`/azure-devops/organizations?connectionId=${connectionId}`),
    ])
    expect(answers.map((res) => res.status)).toEqual([404, 404, 404, 404, 404])
    expect(fake.state.requests).toEqual([])
    expect(await rows()).toHaveLength(1)
  })

  it("says that the deployment has no Entra app, and still removes a connection", async () => {
    const connectionId = await connected()
    const without = (path: string, init?: RequestInit) =>
      request(path, init, seed, envWithoutApp)
    expect(await (await without("/sharepoint/setup")).json()).toEqual({
      isConfigured: false,
    })
    expect((await without("/sharepoint/oauth/start")).status).toBe(503)
    expect(
      (
        await without(`/sharepoint?connectionId=${connectionId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204)
    expect(await rows()).toEqual([])
  })
})
