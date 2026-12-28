import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { useMswServer } from "../../../../test/msw.js"
import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../../db/client.js"
import { accounts, members, users } from "../../../db/schema/auth.js"
import type { ConnectionType } from "../../../db/schema/connections.js"
import { sourceSyncEvents } from "../../../db/schema/workspace_sources.js"
import { decryptConnectionSecret } from "../../../lib/connection-secrets.js"
import { getForgeInstallationByConnectionId } from "../../../models/atlassian-connector.js"
import {
  loadForgeProvisionTarget,
  patchForgeProvisionTarget,
} from "../../../models/forge-provision-target.js"
import {
  getJiraConnection,
  installJiraConnection,
  markJiraConnectionRevoked,
  openJiraInstall,
} from "../../../models/jira-connector.js"
import { listOrgConnections } from "../../../models/org-connections.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const JIRA_APP = "6e1f0b52-0000-4000-8000-00000000000a"
const JIRA_APP_ARI = `ari:cloud:ecosystem::app/${JIRA_APP}`
const CONFLUENCE_APP = "6e1f0b52-0000-4000-8000-00000000000b"
const CONFLUENCE_APP_ARI = `ari:cloud:ecosystem::app/${CONFLUENCE_APP}`
const installUrl = (app: string) =>
  `https://developer.atlassian.com/console/install/${app}?signature=x`

/** False: Jira does not tell the address of the site. */
let siteAnswers = true
let signingKey: CryptoKey
let otherKey: CryptoKey
let publicJwk: JWK
useMswServer(
  http.get(
    "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json",
    () => HttpResponse.json({ keys: [publicJwk] }),
  ),
  http.get(
    "https://api.atlassian.com/ex/jira/:cloudId/rest/api/3/serverInfo",
    () =>
      siteAnswers
        ? HttpResponse.json({ baseUrl: "https://acme.atlassian.net" })
        : new HttpResponse(null, { status: 403 }),
  ),
)

let app: OpenAPIHono<AppEnv>
let env: AppEnv["Variables"]["env"]
type Seed = Awaited<ReturnType<typeof seedSourcesOrg>>
let orgA: Seed
let orgB: Seed
const userIds: string[] = []

beforeAll(async () => {
  const pair = await generateKeyPair("RS256")
  signingKey = pair.privateKey
  otherKey = (await generateKeyPair("RS256")).privateKey
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }
  orgA = await seedSourcesOrg("jira_webhook_a")
  orgB = await seedSourcesOrg("jira_webhook_b")
  env = parseEnv({
    ...process.env,
    JIRA_FORGE_INSTALL_URL: installUrl(JIRA_APP),
    CONFLUENCE_FORGE_INSTALL_URL: installUrl(CONFLUENCE_APP),
  })
  // The routes import the OpenWorkflow client, which reads DATABASE_URL.
  const routes = await import("./atlassian.js")
  app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", env)
    c.set("log", createTestLogger())
    await next()
  })
  routes.registerAtlassianWebhookRoute(app)
})
afterAll(async () => {
  for (const id of userIds)
    await getSystemDb().delete(users).where(eq(users.id, id))
  await orgA.cleanup()
  // The cleanup closes the database.
  initDb(process.env.DATABASE_URL ?? "")
  await orgB.cleanup()
})

const uuid = () => crypto.randomUUID()
type Site = { installationId: string; cloudId: string }
const newSite = (cloudId: string = uuid()): Site => ({
  installationId: uuid(),
  cloudId,
})

/** A person with a linked Atlassian account, in both organizations. */
async function addPerson(orgs = [orgA, orgB], role = "owner") {
  const userId = `user_jira_${uuid()}`
  const accountId = `atl_${uuid()}`
  userIds.push(userId)
  const db = getSystemDb()
  await db
    .insert(users)
    .values({ id: userId, name: "Dev", email: `${userId}@example.com` })
  await db.insert(accounts).values({
    id: `acc_${uuid()}`,
    accountId,
    providerId: "atlassian",
    userId,
    updatedAt: new Date(),
  })
  for (const org of orgs)
    await db.insert(members).values({
      id: `mem_${uuid()}`,
      organizationId: org.orgId,
      userId,
      role,
      createdAt: new Date(),
    })
  return { userId, accountId }
}

const addPending = (
  org: Seed,
  person: { userId: string },
  type: ConnectionType = "jira",
  config: { appId?: string; installOpenedAt?: string | null } = {},
) =>
  org.addConnection(type, {
    status: "pending",
    provisionStatus: "idle",
    installedByUserId: person.userId,
    // The person opened the install, before each other step of a test.
    installOpenedAt: new Date(Date.now() - 1_000).toISOString(),
    ...config,
  })

type Product = "jira" | "confluence"
type Call = {
  product?: Product
  appAri?: string
  key?: CryptoKey
  token?: string
  /** Another audience than the app, or none. */
  aud?: string | null
  noExpiry?: boolean
}

async function call(
  path: string,
  site: Site,
  body: object | undefined,
  {
    product = "jira",
    appAri,
    key = signingKey,
    token = "token-1",
    aud,
    noExpiry = false,
  }: Call = {},
) {
  const id = appAri ?? (product === "jira" ? JIRA_APP_ARI : CONFLUENCE_APP_ARI)
  const jwt = new SignJWT({
    iss: "forge/invocation-token",
    ...(aud === null ? {} : { aud: aud ?? id }),
    app: {
      id,
      installationId: `ari:cloud:ecosystem::installation/${site.installationId}`,
      apiBaseUrl: `https://api.atlassian.com/ex/${product}/${site.cloudId}`,
    },
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt()
  if (!noExpiry) jwt.setExpirationTime("5m")
  const invocation = await jwt.sign(key)
  const response = await app.request(`/api/v1/webhook/atlassian/forge${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${invocation}`,
      "x-forge-oauth-system": token,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return response.status
}

const install = (site: Site, installerAccountId: string, options?: Call) =>
  call(
    "",
    site,
    {
      id: site.installationId,
      eventType: "avi:forge:installed:app",
      installerAccountId,
    },
    options,
  )
const event = (site: Site, body: object, options?: Call) =>
  call("", site, body, options)
const refresh = (site: Site, options?: Call) =>
  call("/token-refresh", site, undefined, options)

async function jira(org: Seed, connectionId: string) {
  const row = await getJiraConnection(org.orgId, connectionId)
  if (!row) throw new Error(`connection ${connectionId} is missing`)
  return row
}
const tokenOf = (row: { appSystemTokenEnc?: string | null }) =>
  row.appSystemTokenEnc
    ? decryptConnectionSecret(row.appSystemTokenEnc, env)
    : null
const listStatus = async (org: Seed, connectionId: string) =>
  (await listOrgConnections(org.orgId)).find((row) => row.id === connectionId)
    ?.status

/** The full syncs and the events that a connection of `orgA` queued. */
async function queued(connectionId: string) {
  const [runs, events] = await Promise.all([
    getSystemDb().execute<{ n: number }>(sql`
      select count(*)::int as n from openworkflow.workflow_runs
      where workflow_name = 'workspace-sources-sync'
        and input->>'connectionId' = ${connectionId}
        and input->'event' is null
        and input->'queuedEvents' is null
        and input->>'kind' = 'connection'`),
    withOrgDbContext(orgA.orgId, (db) =>
      db
        .select({ event: sourceSyncEvents.event })
        .from(sourceSyncEvents)
        .where(eq(sourceSyncEvents.connectionId, connectionId)),
    ),
  ])
  return { runs: runs.rows[0]?.n ?? 0, events: events.map((row) => row.event) }
}

describe("Jira install event (Postgres)", () => {
  it("binds the pending setup of the installer, and stores the token encrypted", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const site = newSite()

    expect(await install(site, person.accountId)).toBe(204)

    const row = await jira(orgA, id)
    expect(row).toMatchObject({
      status: "installed",
      installationId: site.installationId,
      cloudId: site.cloudId,
      appId: JIRA_APP_ARI,
      apiBaseUrl: `https://api.atlassian.com/ex/jira/${site.cloudId}`,
      siteHost: "acme.atlassian.net",
    })
    expect(JSON.stringify(row)).not.toContain("token-1")
    expect(tokenOf(row)).toBe("token-1")
  })

  it.each([
    ["one organization", () => orgA],
    ["two organizations", () => orgB],
  ])(
    "binds each product to its own setup of one person in %s",
    async (_name, confluenceOrg) => {
      const person = await addPerson()
      const org = confluenceOrg()
      const jiraId = await addPending(orgA, person)
      const forgeId = await addPending(org, person, "forge")
      const site = newSite()

      expect(await install(site, person.accountId)).toBe(204)
      expect((await jira(orgA, jiraId)).status).toBe("installed")
      expect(
        await getForgeInstallationByConnectionId(org.orgId, forgeId),
      ).toMatchObject({ status: "pending", cloudId: null })

      const wiki = newSite(site.cloudId)
      expect(
        await install(wiki, person.accountId, { product: "confluence" }),
      ).toBe(204)
      expect(
        await getForgeInstallationByConnectionId(org.orgId, forgeId),
      ).toMatchObject({
        status: "installed",
        installationId: wiki.installationId,
      })
      expect((await jira(orgA, jiraId)).installationId).toBe(
        site.installationId,
      )
    },
  )

  it("never binds an install to the setup of the other product", async () => {
    const wikiOnly = await addPerson()
    const forgeId = await addPending(orgA, wikiOnly, "forge")
    expect(await install(newSite(), wikiOnly.accountId)).toBe(202)
    expect(
      (await getForgeInstallationByConnectionId(orgA.orgId, forgeId))?.status,
    ).toBe("pending")

    const jiraOnly = await addPerson()
    const jiraId = await addPending(orgA, jiraOnly)
    expect(
      await install(newSite(), jiraOnly.accountId, { product: "confluence" }),
    ).toBe(202)
    expect((await jira(orgA, jiraId)).status).toBe("pending")
  })

  it.each([
    ["the first organization", true],
    ["the second organization", false],
  ])(
    "binds only the setup that the person opened last, in %s",
    async (_name, firstIsLast) => {
      const person = await addPerson()
      const openedAt = (isLast: boolean) => ({
        installOpenedAt: isLast
          ? "2026-12-02T00:00:00.000Z"
          : "2026-12-01T00:00:00.000Z",
      })
      const a = await addPending(orgA, person, "jira", openedAt(firstIsLast))
      const b = await addPending(orgB, person, "jira", openedAt(!firstIsLast))
      const site = newSite()

      expect(await install(site, person.accountId)).toBe(204)

      const rows = [await jira(orgA, a), await jira(orgB, b)]
      const [last, other] = firstIsLast ? rows : rows.toReversed()
      expect(last).toMatchObject({
        status: "installed",
        installationId: site.installationId,
      })
      expect(last && tokenOf(last)).toBe("token-1")
      expect(other?.status).toBe("pending")
      expect(other?.appSystemTokenEnc ?? null).toBeNull()
      expect(other?.cloudId ?? null).toBeNull()
    },
  )

  it("binds the setup that names the signed app before a setup that only trusts it", async () => {
    const person = await addPerson()
    const named = await addPending(orgA, person, "jira", {
      appId: JIRA_APP_ARI,
    })
    const other = await addPending(orgB, person)
    expect(await install(newSite(), person.accountId)).toBe(204)
    expect((await jira(orgA, named)).status).toBe("installed")
    expect((await jira(orgB, other)).status).toBe("pending")
  })

  it("binds the app that the self-host provisioning registered, with no install URL", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const ref = { orgId: orgA.orgId, connectionId: id }
    const ownApp = `ari:cloud:ecosystem::app/${uuid()}`
    expect(await install(newSite(), person.accountId, { appAri: ownApp })).toBe(
      202,
    )

    await patchForgeProvisionTarget(
      { ...ref, product: "jira" },
      { appId: ownApp, provisionStatus: "running" },
    )
    expect(await loadForgeProvisionTarget(ref)).toMatchObject({
      product: "jira",
      appId: ownApp,
      installationId: null,
    })
    expect(await install(newSite(), person.accountId, { appAri: ownApp })).toBe(
      204,
    )
    expect(await jira(orgA, id)).toMatchObject({
      status: "installed",
      appId: ownApp,
    })
  })

  // A site has one installation of an app. After an uninstall, a new install
  // that binds organization B gives B the events and the hourly token. The
  // installation of A is gone, so its token refresh never comes again.
  it("moves a site to the new setup, and the old connection needs a reconnect", async () => {
    const person = await addPerson()
    const a = await addPending(orgA, person)
    const first = newSite()
    await install(first, person.accountId)
    const b = await addPending(orgB, person)
    const second = newSite(first.cloudId)

    expect(await install(second, person.accountId, { token: "token-2" })).toBe(
      204,
    )

    expect(await jira(orgB, b)).toMatchObject({
      status: "installed",
      installationId: second.installationId,
    })
    const old = await jira(orgA, a)
    expect(old).toMatchObject({
      status: "revoked",
      cloudId: first.cloudId,
      installationId: first.installationId,
    })
    expect(await listStatus(orgA, a)).toBe("needs_reconnect")

    // The token of the new installation goes to B only.
    expect(await refresh(second, { token: "token-3" })).toBe(204)
    expect(tokenOf(await jira(orgB, b))).toBe("token-3")
    expect(tokenOf(await jira(orgA, a))).toBe("token-1")
    expect(await listStatus(orgA, a)).toBe("needs_reconnect")
  })

  it.each([
    ["an installed connection", false],
    ["a connection that Jira refused before", true],
  ])(
    "does not bring back %s with a late call of the replaced installation",
    async (_name, refused) => {
      const person = await addPerson()
      const a = await addPending(orgA, person)
      const first = newSite()
      await install(first, person.accountId)
      if (refused) await markJiraConnectionRevoked(await jira(orgA, a))
      const b = await addPending(orgB, person)
      const second = newSite(first.cloudId)
      await install(second, person.accountId, { token: "token-2" })
      const before = [await jira(orgA, a), await jira(orgB, b)]
      const runs = await queued(a)

      expect(await refresh(first, { token: "late" })).toBe(202)
      expect(await install(first, person.accountId, { token: "late" })).toBe(
        202,
      )
      expect(
        await event(first, {
          eventType: "avi:jira:updated:issue",
          issue: { id: "10001", key: "ENG-1" },
        }),
      ).toBe(202)

      expect([await jira(orgA, a), await jira(orgB, b)]).toEqual(before)
      expect(await listStatus(orgA, a)).toBe("needs_reconnect")
      expect(await queued(a)).toEqual(runs)

      // A reconnect of A takes the site back, with a new installation.
      await openJiraInstall({
        orgId: orgA.orgId,
        userId: person.userId,
        connectionId: a,
      })
      const third = newSite(first.cloudId)
      expect(await install(third, person.accountId)).toBe(204)
      expect(await listStatus(orgA, a)).toBe("connected")
      expect(await listStatus(orgB, b)).toBe("needs_reconnect")
      expect(await refresh(third, { token: "token-4" })).toBe(204)
      expect(tokenOf(await jira(orgA, a))).toBe("token-4")
    },
  )

  it("changes nothing for an app that is not trusted", async () => {
    const person = await addPerson()
    const pending = await addPending(orgA, person)
    const installed = await addPending(orgB, person, "jira")
    const site = newSite()
    // Only B is installed; A waits.
    await getSystemDb()
      .delete(members)
      .where(
        and(
          eq(members.userId, person.userId),
          eq(members.organizationId, orgA.orgId),
        ),
      )
    await install(site, person.accountId)
    await getSystemDb()
      .insert(members)
      .values({
        id: `mem_${uuid()}`,
        organizationId: orgA.orgId,
        userId: person.userId,
        role: "owner",
        createdAt: new Date(),
      })
    const before = [await jira(orgA, pending), await jira(orgB, installed)]
    expect(before.map((row) => row.status)).toEqual(["pending", "installed"])

    const appAri = `ari:cloud:ecosystem::app/${uuid()}`
    // A new installation finds no row that trusts the app.
    expect(
      await install(newSite(site.cloudId), person.accountId, { appAri }),
    ).toBe(202)
    // The installation of B is known, and its app is another one.
    expect(await install(site, person.accountId, { appAri })).toBe(401)

    expect([await jira(orgA, pending), await jira(orgB, installed)]).toEqual(
      before,
    )
  })

  it("does not bind the setup of a person who left the organization", async () => {
    const person = await addPerson([orgB])
    const id = await addPending(orgA, person)
    expect(await install(newSite(), person.accountId)).toBe(202)
    expect((await jira(orgA, id)).status).toBe("pending")
  })

  it("does not bind the setup of a person who is no admin any more", async () => {
    const member = await addPerson([orgA], "member")
    const id = await addPending(orgA, member)
    expect(await install(newSite(), member.accountId)).toBe(202)
    expect((await jira(orgA, id)).status).toBe("pending")

    const admin = await addPerson([orgA], "admin")
    const other = await addPending(orgA, admin)
    expect(await install(newSite(), admin.accountId)).toBe(204)
    expect((await jira(orgA, other)).status).toBe("installed")
  })

  it("binds nothing when another person installs the app", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    expect(await install(newSite(), `atl_${uuid()}`)).toBe(202)
    expect((await jira(orgA, id)).status).toBe("pending")
  })

  it("brings a connection back after an uninstall and a new install", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const first = newSite()
    await install(first, person.accountId)
    // Jira refused the token of the old installation.
    await markJiraConnectionRevoked(await jira(orgA, id))
    expect(await listStatus(orgA, id)).toBe("needs_reconnect")

    const second = newSite(first.cloudId)
    expect(await install(second, person.accountId, { token: "token-2" })).toBe(
      204,
    )
    const row = await jira(orgA, id)
    expect(row).toMatchObject({
      status: "installed",
      installationId: second.installationId,
    })
    expect(tokenOf(row)).toBe("token-2")
    // It reads what it missed: one full sync for each install.
    expect((await queued(id)).runs).toBe(2)
  })

  it("brings a connection back for the person who opened the reconnect, not their older setup", async () => {
    const first = await addPerson()
    const id = await addPending(orgA, first)
    const site = newSite()
    await install(site, first.accountId)
    const second = await addPerson()
    const draft = await addPending(orgB, second)
    await openJiraInstall({
      orgId: orgA.orgId,
      userId: second.userId,
      connectionId: id,
    })
    const again = newSite(site.cloudId)
    expect(await install(again, second.accountId)).toBe(204)
    expect((await jira(orgA, id)).installationId).toBe(again.installationId)
    expect((await jira(orgB, draft)).status).toBe("pending")
  })

  it("binds no older setup when the person reconnects on the wrong site", async () => {
    const person = await addPerson()
    const draft = await addPending(orgB, person)
    await openJiraInstall({
      orgId: orgB.orgId,
      userId: person.userId,
      connectionId: draft,
    })
    const site = newSite()
    const id = await addPending(orgA, person, "jira", { appId: JIRA_APP_ARI })
    expect(await install(site, person.accountId)).toBe(204)
    const open = () =>
      openJiraInstall({
        orgId: orgA.orgId,
        userId: person.userId,
        connectionId: id,
      })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await open()

    expect(await install(newSite(), person.accountId)).toBe(202)
    expect((await jira(orgB, draft)).status).toBe("pending")
    expect((await jira(orgA, id)).installationId).toBe(site.installationId)

    // The reconnect on the right site ends it, and the setup can go on.
    expect(await install(newSite(site.cloudId), person.accountId)).toBe(204)
    expect(await install(newSite(), person.accountId)).toBe(204)
    expect((await jira(orgB, draft)).status).toBe("installed")
  })

  it("binds no older setup when the person reconnects a connection of another app", async () => {
    const person = await addPerson()
    const ownApp = `ari:cloud:ecosystem::app/${uuid()}`
    const draft = await addPending(orgB, person)
    const id = await addPending(orgA, person, "jira", { appId: ownApp })
    const site = newSite()
    await install(site, person.accountId, { appAri: ownApp })
    await openJiraInstall({
      orgId: orgA.orgId,
      userId: person.userId,
      connectionId: id,
    })

    expect(await install(newSite(site.cloudId), person.accountId)).toBe(202)
    expect((await jira(orgB, draft)).status).toBe("pending")
    expect((await jira(orgA, id)).installationId).toBe(site.installationId)
  })

  it("binds the connection of the site, not a setup whose install nobody opened", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const site = newSite()
    await install(site, person.accountId)
    const draft = await addPending(orgB, person, "jira", {
      installOpenedAt: null,
    })
    expect(await install(newSite(), person.accountId)).toBe(202)
    const again = newSite(site.cloudId)
    expect(await install(again, person.accountId)).toBe(204)
    expect((await jira(orgA, id)).installationId).toBe(again.installationId)
    expect((await jira(orgB, draft)).status).toBe("pending")
  })

  it("binds no setup to an upgrade of an installation that it does not know", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const site = newSite()
    const upgrade = (token: string) =>
      event(
        site,
        {
          eventType: "avi:forge:upgraded:app",
          installerAccountId: person.accountId,
        },
        { token },
      )
    expect(await upgrade("token-1")).toBe(202)
    expect((await jira(orgA, id)).status).toBe("pending")

    await install(site, person.accountId)
    expect(await upgrade("token-2")).toBe(204)
    expect(tokenOf(await jira(orgA, id))).toBe("token-2")
  })

  it("does not bring back an installation that was replaced during its own call", async () => {
    const person = await addPerson()
    const a = await addPending(orgA, person)
    const first = newSite()
    await install(first, person.accountId)
    // The call read the row before another connection replaced it.
    const readBefore = await jira(orgA, a)
    await addPending(orgB, person)
    await install(newSite(first.cloudId), person.accountId)

    expect(
      await installJiraConnection({
        connection: readBefore,
        env,
        installationId: first.installationId,
        cloudId: first.cloudId,
        apiBaseUrl: readBefore.apiBaseUrl ?? "",
        appId: JIRA_APP_ARI,
        appSystemToken: "late",
      }),
    ).toBeUndefined()
    expect(await listStatus(orgA, a)).toBe("needs_reconnect")
    expect(tokenOf(await jira(orgA, a))).toBe("token-1")
  })

  it("does not move an installed connection to another site", async () => {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const site = newSite()
    await install(site, person.accountId)
    expect(await install(newSite(), person.accountId)).toBe(202)
    expect((await jira(orgA, id)).cloudId).toBe(site.cloudId)
  })
})

describe("Jira events and token refresh (Postgres)", () => {
  async function installed() {
    const person = await addPerson()
    const id = await addPending(orgA, person)
    const site = newSite()
    await install(site, person.accountId)
    return { id, site }
  }
  const updated = {
    eventType: "avi:jira:updated:issue",
    issue: { id: "10001", key: "ENG-1", fields: { summary: "Secret text" } },
  }

  it("queues the changed issue, without its content", async () => {
    const { id, site } = await installed()
    expect(await event(site, updated)).toBe(204)
    expect((await queued(id)).events).toEqual([
      {
        projectKeys: ["ENG"],
        issueIds: ["10001"],
        keys: ["ENG-1"],
      },
    ])
  })

  it("refuses a wrong signature and another app, and queues nothing", async () => {
    const { id, site } = await installed()
    expect(await event(site, updated, { key: otherKey })).toBe(401)
    expect(
      await event(site, updated, {
        appAri: `ari:cloud:ecosystem::app/${uuid()}`,
      }),
    ).toBe(401)
    expect(await event({ ...site, cloudId: uuid() }, updated)).toBe(202)
    expect((await queued(id)).events).toEqual([])
  })

  it.each<[string, Call]>([
    ["another audience", { aud: CONFLUENCE_APP_ARI }],
    ["no audience", { aud: null }],
    ["no end", { noExpiry: true }],
  ])("refuses a signed token with %s on each route", async (_name, options) => {
    const { id, site } = await installed()
    const person = await addPerson()
    const draft = await addPending(orgA, person)
    expect(await install(newSite(), person.accountId, options)).toBe(401)
    expect(await event(site, updated, options)).toBe(401)
    expect(await refresh(site, { ...options, token: "token-2" })).toBe(401)
    expect((await jira(orgA, draft)).status).toBe("pending")
    expect(tokenOf(await jira(orgA, id))).toBe("token-1")
    expect((await queued(id)).events).toEqual([])
  })

  it("accepts an event with no connection, and an unknown event", async () => {
    expect(await event(newSite(), updated)).toBe(202)
    const { id, site } = await installed()
    expect(await event(site, { eventType: "avi:jira:viewed:issue" })).toBe(202)
    expect((await queued(id)).events).toEqual([])
  })

  it("saves the hourly token, and a revoked connection recovers with a full sync", async () => {
    const { id, site } = await installed()
    expect(await refresh(site, { token: "token-2" })).toBe(204)
    expect(tokenOf(await jira(orgA, id))).toBe("token-2")
    expect((await queued(id)).runs).toBe(1)

    await markJiraConnectionRevoked(await jira(orgA, id))
    expect(await refresh(site, { token: "token-3" })).toBe(204)
    expect(await jira(orgA, id)).toMatchObject({ status: "installed" })
    expect((await queued(id)).runs).toBe(2)
  })

  it("installs without the address of the site, and saves it with the next token", async () => {
    siteAnswers = false
    const { id, site } = await installed()
    expect(await jira(orgA, id)).toMatchObject({ status: "installed" })
    expect((await jira(orgA, id)).siteHost ?? null).toBeNull()
    siteAnswers = true
    await refresh(site)
    expect((await jira(orgA, id)).siteHost).toBe("acme.atlassian.net")
  })

  it("does not mark a connection revoked when Forge sent a newer token", async () => {
    const { id, site } = await installed()
    const refused = await jira(orgA, id)
    await refresh(site, { token: "token-2" })
    await markJiraConnectionRevoked(refused)
    expect((await jira(orgA, id)).status).toBe("installed")
  })

  it("refuses the token refresh of another app", async () => {
    const { id, site } = await installed()
    expect(
      await refresh(site, {
        appAri: `ari:cloud:ecosystem::app/${uuid()}`,
        token: "token-2",
      }),
    ).toBe(401)
    expect(tokenOf(await jira(orgA, id))).toBe("token-1")
  })
})
