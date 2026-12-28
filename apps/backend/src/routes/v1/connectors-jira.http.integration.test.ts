import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { useMswServer } from "../../../test/msw.js"
import type { AppEnv } from "../../app/env.js"
import { resetBetterAuthForTests } from "../../auth/config.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../db/client.js"
import { accounts, members } from "../../db/schema/auth.js"
import {
  connectionDirectory,
  connections,
} from "../../db/schema/connections.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../../lib/connection-secrets.js"
import {
  deleteJiraConnection,
  getJiraConnection,
  openJiraSetup,
  patchJiraConnection,
} from "../../models/jira-connector.js"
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

const REST = "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3"
let catalogReads = 0
const authorized = (request: Request) => {
  catalogReads += 1
  return request.headers.get("authorization") === "Bearer token-1"
}
useMswServer(
  http.get(`${REST}/project/search`, ({ request }) =>
    authorized(request)
      ? HttpResponse.json({
          isLast: true,
          values: [{ id: "1", key: "ENG", name: "Engineering" }],
        })
      : new HttpResponse(null, { status: 401 }),
  ),
  http.get(`${REST}/field`, ({ request }) =>
    authorized(request)
      ? HttpResponse.json([
          { id: "customfield_10031", name: "Severity", custom: true },
        ])
      : new HttpResponse(null, { status: 401 }),
  ),
)

describe("Jira connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  const env = parseEnv({
    ...process.env,
    JIRA_FORGE_INSTALL_URL:
      "https://developer.atlassian.com/console/install/6e1f0b52-0000-4000-8000-00000000000a",
  })

  function createApp() {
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
    return app
  }

  const request = (
    path: string,
    {
      method = "GET",
      body,
      who = seed,
    }: {
      method?: string
      body?: object
      who?: SeededOrg
    } = {},
  ) =>
    createApp().request(`http://backend.test/${who.orgSlug}/api/v1${path}`, {
      method,
      headers: { cookie: who.cookie, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  async function setup(query = "") {
    const res = await request(`/connectors/jira/installation${query}`, {
      method: "POST",
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { id: string }).id
  }
  const read = async (id: string) => {
    const row = await getJiraConnection(seed.orgId, id)
    if (!row) throw new Error("no connection")
    return row
  }
  const install = (id: string, token = "token-1") =>
    patchJiraConnection(seed.orgId, id, {
      status: "installed",
      apiBaseUrl: "https://api.atlassian.com/ex/jira/cloud-1",
      appSystemTokenEnc: encryptConnectionSecret(token, env),
    })
  const removeAll = () =>
    withOrgDbContext(seed.orgId, (db) =>
      db.delete(connections).where(eq(connections.orgId, seed.orgId)),
    )

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  afterAll(async () => {
    await removeAll()
    await getSystemDb()
      .delete(connectionDirectory)
      .where(eq(connectionDirectory.orgId, seed.orgId))
    for (const cleaned of [otherSeed, seed]) {
      if (!cleaned) continue
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      await cleanupSeededOrg(cleaned)
    }
    vi.unstubAllEnvs()
  })

  it("opens one draft for a user, and cancels it while it is empty", async () => {
    const id = await setup()
    expect(await setup()).toBe(id)
    const status = await request(`/connectors/jira/status?connectionId=${id}`)
    expect(await status.json()).toEqual({
      status: "pending",
      isLinked: false,
      siteHost: null,
      provisionStatus: "idle",
      provisionMessage: null,
    })
    const capabilities = await request(`/capabilities?connectionId=${id}`)
    expect(await capabilities.json()).toEqual({
      jiraForgeInstallUrl: env.JIRA_FORGE_INSTALL_URL,
    })

    // A connection with an app of its own does not trust the hosted app.
    await patchJiraConnection(seed.orgId, id, {
      appId: `ari:cloud:ecosystem::app/${crypto.randomUUID()}`,
    })
    const own = await request(`/capabilities?connectionId=${id}`)
    expect(await own.json()).toEqual({ jiraForgeInstallUrl: null })

    const cancel = () =>
      request(`/connectors/jira/installation?connectionId=${id}`, {
        method: "DELETE",
      })
    expect((await cancel()).status).toBe(204)
    expect(await getJiraConnection(seed.orgId, id)).toBeUndefined()

    // An install event can come after the user opened the install.
    const opened = await setup()
    expect(await setup(`?connectionId=${opened}`)).toBe(opened)
    expect(
      (
        await request(`/connectors/jira/installation?connectionId=${opened}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(409)
    await removeAll()
  })

  it("gives the setup of another admin to the user who opens its install", async () => {
    const id = await setup()
    await patchJiraConnection(seed.orgId, id, {
      installedByUserId: "user_of_another_admin",
    })
    expect(await setup(`?connectionId=${id}`)).toBe(id)
    const row = await read(id)
    expect(row.installedByUserId).toBe(seed.userId)
    expect(row.installOpenedAt).toBeTruthy()
    // No second draft: the install event can bind only this one.
    expect(await setup()).toBe(id)
    expect(
      (
        await request("/connectors/jira/installation?connectionId=con_none", {
          method: "POST",
        })
      ).status,
    ).toBe(404)
    await removeAll()
  })

  it("refuses a second setup in another organization", async () => {
    await setup(`?connectionId=${await setup()}`)
    await getSystemDb()
      .insert(members)
      .values({
        id: `mem_${crypto.randomUUID()}`,
        organizationId: otherSeed.orgId,
        userId: seed.userId,
        role: "owner",
        createdAt: new Date(),
      })
    const res = await request("/connectors/jira/installation", {
      method: "POST",
      who: { ...otherSeed, cookie: seed.cookie },
    })
    expect(res.status).toBe(409)

    // Also when the user takes over the setup of another admin there.
    const elsewhere = await openJiraSetup({
      orgId: otherSeed.orgId,
      userId: otherSeed.userId,
    })
    const provision = await request("/connectors/jira/provision", {
      method: "POST",
      who: { ...otherSeed, cookie: seed.cookie },
      body: {
        connectionId: elsewhere.id,
        siteHost: "example.atlassian.net",
        forgeApiToken: "forge-token-1",
        forgeOperatorEmail: "operator@example.com",
      },
    })
    expect(provision.status).toBe(409)
    expect(await getJiraConnection(otherSeed.orgId, elsewhere.id)).toEqual(
      elsewhere,
    )
    await deleteJiraConnection(otherSeed.orgId, elsewhere.id)
    await removeAll()
  })

  it("gives the projects and custom fields, and shows a refused token as a reconnect", async () => {
    const id = await setup()
    const catalog = () => request(`/connectors/jira/catalog?connectionId=${id}`)
    expect((await catalog()).status).toBe(400)

    await install(id)
    expect(await (await catalog()).json()).toEqual({
      projects: [{ key: "ENG", name: "Engineering" }],
      customFields: [{ id: "customfield_10031", name: "Severity" }],
    })

    await install(id, "expired")
    const refused = await catalog()
    expect(refused.status).toBe(400)
    expect(JSON.stringify(await refused.json())).not.toContain("expired")
    expect((await read(id)).status).toBe("revoked")

    // Jira can still accept the token of a replaced connection.
    await install(id)
    await patchJiraConnection(seed.orgId, id, {
      status: "revoked",
      replacedAt: new Date().toISOString(),
    })
    const before = catalogReads
    expect((await catalog()).status).toBe(400)
    expect(catalogReads).toBe(before)
    await removeAll()
  })

  it("saves the Forge token encrypted, and starts the provisioning", async () => {
    const id = await setup()
    const body = {
      connectionId: id,
      siteHost: "https://Example.atlassian.net/",
      forgeApiToken: "forge-token-1",
      forgeOperatorEmail: "operator@example.com",
    }
    const res = await request("/connectors/jira/provision", {
      method: "POST",
      body,
    })
    expect(res.status).toBe(202)
    const row = await read(id)
    expect(row).toMatchObject({
      siteHost: "example.atlassian.net",
      provisionStatus: "running",
    })
    expect(JSON.stringify(row)).not.toContain("forge-token-1")
    expect(decryptConnectionSecret(row.forgeApiTokenEnc ?? "", env)).toBe(
      "forge-token-1",
    )
    // The queue holds no secret.
    const runs = await getSystemDb().execute<{ input: unknown }>(sql`
      select input from openworkflow.workflow_runs
      where workflow_name = 'forge-provision'
        and input->>'connectionId' = ${id}`)
    expect(runs.rows).toHaveLength(1)
    expect(JSON.stringify(runs.rows)).not.toMatch(/forge-token|operator@/)

    for (const siteHost of ["evil.example.com", "a.atlassian.net/x", "-s x"])
      expect(
        (
          await request("/connectors/jira/provision", {
            method: "POST",
            body: { ...body, siteHost },
          })
        ).status,
      ).toBe(400)
    await removeAll()
  })

  it("keeps the secret of the Atlassian OAuth app encrypted, and links with it", async () => {
    const id = await setup()
    const path = `/org/atlassian-oauth?connectionId=${id}`
    expect(
      (
        await request(path, {
          method: "PUT",
          body: { clientId: "client-1", clientSecret: "oauth-secret-1" },
        })
      ).status,
    ).toBe(204)
    expect(JSON.stringify(await read(id))).not.toContain("oauth-secret-1")
    const saved = await (await request(path)).json()
    expect(saved).toMatchObject({
      oauthAppSaved: true,
      atlassianOAuthClientId: "client-1",
    })
    expect(JSON.stringify(saved)).not.toContain("oauth-secret-1")

    const authorize = await request(
      `/org/atlassian-oauth/authorize?connectionId=${id}`,
    )
    expect(authorize.status).toBe(302)
    const target = new URL(authorize.headers.get("location") ?? "")
    expect(target.hostname).toBe("auth.atlassian.com")
    expect(target.searchParams.get("client_id")).toBe("client-1")
    expect(target.searchParams.get("scope")).toBe("read:me")
    await removeAll()
  })

  it("links with the app of the deployment, and asks for the identity only", async () => {
    vi.stubEnv("ATLASSIAN_CLIENT_ID", "global-client")
    vi.stubEnv("ATLASSIAN_CLIENT_SECRET", "global-secret")
    resetBetterAuthForTests()
    try {
      const id = await setup()
      const returnTo = `/${seed.orgSlug}/connectors?jiraConnectionId=${id}`
      const res = await request(
        `/org/atlassian-oauth/authorize?${new URLSearchParams({ connectionId: id, returnTo })}`,
      )
      expect(res.status).toBe(302)
      const target = new URL(res.headers.get("location") ?? "")
      expect(target.origin).toBe("https://auth.atlassian.com")
      expect(target.searchParams.get("client_id")).toBe("global-client")
      expect(target.searchParams.get("scope")).toBe("read:me")
      expect(target.searchParams.get("state")).toBeTruthy()
      expect(res.headers.getSetCookie().join()).toContain("state")
      await removeAll()
    } finally {
      vi.stubEnv("ATLASSIAN_CLIENT_ID", undefined)
      vi.stubEnv("ATLASSIAN_CLIENT_SECRET", undefined)
      resetBetterAuthForTests()
    }
  })

  it("removes the connection, and is closed to a member and to another organization", async () => {
    const id = await setup()
    await install(id)
    for (const path of ["status", "catalog"])
      expect(
        (
          await request(`/connectors/jira/${path}?connectionId=${id}`, {
            who: otherSeed,
          })
        ).status,
      ).toBe(404)
    const remove = () =>
      request(`/connectors/jira?connectionId=${id}`, { method: "DELETE" })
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
    await setRole("owner")
    expect((await remove()).status).toBe(204)
    expect((await remove()).status).toBe(404)
    const directory = await getSystemDb()
      .select()
      .from(connectionDirectory)
      .where(eq(connectionDirectory.connectionId, id))
    expect(directory).toEqual([])
  })

  it("tells that the user linked an Atlassian account", async () => {
    const id = await setup()
    await getSystemDb()
      .insert(accounts)
      .values({
        id: `acc_${crypto.randomUUID()}`,
        accountId: `atl_${crypto.randomUUID()}`,
        providerId: "atlassian",
        userId: seed.userId,
        accessToken: "user-token",
        updatedAt: new Date(),
      })
    const status = await request(`/connectors/jira/status?connectionId=${id}`)
    expect(await status.json()).toMatchObject({ isLinked: true })
    await removeAll()
  })
})
