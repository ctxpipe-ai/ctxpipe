import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../db/client.js"
import { members } from "../../db/schema/auth.js"
import {
  connectionDirectory,
  connections,
} from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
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

const API = "https://sentry.io/api/0"
const REGION_API = "https://us.sentry.io/api/0"
/** The headers of the last page of a list. */
const LAST_PAGE = {
  headers: {
    Link: `<${REGION_API}/x/>; rel="next"; results="false"; cursor="0:100:0"`,
  },
}
const GOOD_TOKEN = "good-token-fixture"
const CLIENT_SECRET = "client-secret-fixture"
const organization = (slug: string) =>
  HttpResponse.json({ slug, links: { regionUrl: "https://us.sentry.io" } })
const server = setupServer(
  http.get(`${API}/`, ({ request }) =>
    request.headers.get("authorization") === `Bearer ${GOOD_TOKEN}`
      ? HttpResponse.json({
          auth: { scopes: ["org:read", "project:read", "event:read"] },
        })
      : HttpResponse.json({ detail: "Invalid token" }, { status: 401 }),
  ),
  http.get(`${API}/organizations/:slug/`, ({ params }) =>
    params.slug === "acme"
      ? organization("acme")
      : HttpResponse.json({ detail: "Not found" }, { status: 404 }),
  ),
  http.get(`${REGION_API}/organizations/acme/projects/`, () =>
    HttpResponse.json(
      [
        { slug: "web-app", name: "Web App" },
        { slug: "checkout", name: "Checkout" },
      ],
      LAST_PAGE,
    ),
  ),
)

describe("Sentry connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  const env = parseEnv(process.env as Record<string, string | undefined>)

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

  const requestAs = (who: SeededOrg, path: string, init: RequestInit = {}) =>
    createApp().request(
      `http://backend.test/${who.orgSlug}/api/v1/connectors${path}`,
      {
        ...init,
        headers: {
          cookie: who.cookie,
          "content-type": "application/json",
          ...init.headers,
        },
      },
    )
  const request = (path: string, init: RequestInit = {}) =>
    requestAs(seed, path, init)

  const connect = (body: Record<string, unknown>) =>
    request("/sentry", {
      method: "POST",
      body: JSON.stringify({ clientSecret: CLIENT_SECRET, ...body }),
    })

  async function storedConfig(connectionId: string) {
    const [row] = await withOrgDbContext(seed.orgId, (db) =>
      db
        .select({ config: connections.config })
        .from(connections)
        .where(eq(connections.id, connectionId)),
    )
    return row?.config
  }

  async function setRole(role: string) {
    await getSystemDb()
      .update(members)
      .set({ role })
      .where(
        and(
          eq(members.organizationId, seed.orgId),
          eq(members.userId, seed.userId),
        ),
      )
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  afterEach(() => server.resetHandlers())
  afterAll(async () => {
    server.close()
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seed.orgId}`,
    )
    await withOrgDbContext(seed.orgId, (db) =>
      db.delete(connections).where(eq(connections.orgId, seed.orgId)),
    )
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

  it("connects with a checked token, stores it encrypted, and lists the connection", async () => {
    const res = await connect({
      organizationSlug: "acme",
      apiToken: GOOD_TOKEN,
    })

    expect(res.status).toBe(200)
    const { connectionId } = (await res.json()) as { connectionId: string }
    const stored = await storedConfig(connectionId)
    expect(stored).toMatchObject({ apiHost: "us.sentry.io" })
    expect(JSON.stringify(stored)).not.toContain(GOOD_TOKEN)
    expect(JSON.stringify(stored)).not.toContain(CLIENT_SECRET)
    const list = (await (await request("")).json()) as {
      items: Array<{ id: string; type: string; displayName: string | null }>
    }
    expect(list.items).toContainEqual(
      expect.objectContaining({
        id: connectionId,
        type: "sentry",
        displayName: "acme",
      }),
    )
    const [directory] = await getSystemDb()
      .select()
      .from(connectionDirectory)
      .where(eq(connectionDirectory.connectionId, connectionId))
    expect(directory?.type).toBe("sentry")
  })

  it("gives the reason of Sentry for a bad token, and saves nothing", async () => {
    const before = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )

    const res = await connect({ organizationSlug: "acme", apiToken: "bad" })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "Sentry does not accept this token.",
    })
    const after = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )
    expect(after).toHaveLength(before.length)
  })

  it.each([
    [
      "too many",
      ["org:read", "project:read", "event:read", "org:admin"],
      "Remove these permissions from the integration: org:admin.",
    ],
    [
      "too few",
      ["org:read"],
      "Give the integration these permissions: project:read, event:read.",
    ],
  ])(
    "refuses a token with %s scopes, and names them",
    async (_name, scopes, reason) => {
      server.use(
        http.get(`${API}/`, () => HttpResponse.json({ auth: { scopes } })),
      )
      const res = await connect({
        organizationSlug: "acme",
        apiToken: GOOD_TOKEN,
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(reason)
    },
  )

  it("asks to try again when Sentry does not answer, and saves nothing", async () => {
    server.use(
      http.get(`${API}/`, () => HttpResponse.json({}, { status: 503 })),
    )
    const res = await connect({
      organizationSlug: "acme",
      apiToken: GOOD_TOKEN,
    })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: "Sentry did not answer. Try again in a minute.",
    })
  })

  it("needs the client secret for a new connection", async () => {
    const res = await connect({
      organizationSlug: "acme",
      apiToken: GOOD_TOKEN,
      clientSecret: undefined,
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Paste the client secret" })
  })

  it("refuses a token that a header cannot hold, and does not repeat it", async () => {
    const res = await connect({
      organizationSlug: "acme",
      apiToken: "secret\nfixture",
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "Paste the token again, with no spaces",
    })
  })

  it("refuses an organization slug that is not a slug, and calls no Sentry API", async () => {
    const calls: string[] = []
    server.use(
      http.all("https://sentry.io/*", ({ request }) => {
        calls.push(request.url)
        return new HttpResponse(null, { status: 500 })
      }),
    )

    const res = await connect({
      organizationSlug: "acme/projects/x?y=",
      apiToken: GOOD_TOKEN,
    })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "Use the Sentry organization slug, for example acme-inc",
    })
    expect(calls).toEqual([])
  })

  it("shows the status and the webhook URL, without secrets", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }

    const res = await request(`/sentry/status?connectionId=${connectionId}`)

    expect(await res.json()).toEqual({
      status: "installed",
      organizationSlug: "acme",
      webhookUrl: `${env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/sentry/${connectionId}`,
    })
  })

  it("lists the projects of the organization for the scope picker", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }

    const res = await request(`/sentry/projects?connectionId=${connectionId}`)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      items: [
        { slug: "web-app", name: "Web App" },
        { slug: "checkout", name: "Checkout" },
      ],
      truncated: false,
    })
  })

  it("gives an empty list for an organization with no project", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }
    server.use(
      http.get(`${REGION_API}/organizations/acme/projects/`, () =>
        HttpResponse.json([], LAST_PAGE),
      ),
    )
    const res = await request(`/sentry/projects?connectionId=${connectionId}`)
    expect(await res.json()).toEqual({ items: [], truncated: false })
  })

  it("marks the connection when Sentry revoked its token, and a reconnect repairs it", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }
    const status = async () =>
      (
        (await (
          await request(`/sentry/status?connectionId=${connectionId}`)
        ).json()) as { status: string }
      ).status
    server.use(
      http.get(`${REGION_API}/organizations/acme/projects/`, () =>
        HttpResponse.json({ detail: "Invalid token" }, { status: 401 }),
      ),
    )

    const res = await request(`/sentry/projects?connectionId=${connectionId}`)

    expect(res.status).toBe(400)
    expect(await status()).toBe("revoked")
    const workspaceId = generateObjectId("ws")
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "sentry-reconnect",
        displayName: "Reconnect",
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
          sourceKey: "errors",
          provider: "sentry",
          connectionId,
          scope: { projects: ["web-app"] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })
    const secretOf = async () =>
      (await storedConfig(connectionId))?.clientSecretEnc
    const savedSecret = await secretOf()
    // A Sync now a moment ago does not hold back the sync of the reconnect.
    const { requestConnectionSourcesSync } =
      await import("../../domain/workspace-sources/enqueue.js")
    await requestConnectionSourcesSync({
      orgId: seed.orgId,
      connectionId,
      now: new Date(),
    })
    // Sentry no longer shows the client secret, so the user leaves it empty.
    await connect({
      connectionId,
      organizationSlug: "acme",
      apiToken: GOOD_TOKEN,
      clientSecret: undefined,
    })
    expect(await status()).toBe("installed")
    expect(await secretOf()).toBe(savedSecret)
    // The files are old after a revoke, so the reconnect queues a sync.
    const runs = await getSystemDb().execute(
      sql`select id from openworkflow.workflow_runs where workflow_name = 'workspace-sources-sync' and input->>'connectionId' = ${connectionId}`,
    )
    expect(runs.rows).toHaveLength(2)
  })

  it("replaces the token on a reconnect, but not for another organization", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }
    server.use(
      http.get(`${API}/organizations/other/`, () => organization("other")),
    )

    expect(
      (
        await connect({
          connectionId,
          organizationSlug: "acme",
          apiToken: GOOD_TOKEN,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await connect({
          connectionId,
          organizationSlug: "other",
          apiToken: GOOD_TOKEN,
        })
      ).status,
    ).toBe(409)
  })

  it("removes the connection and its directory row", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }

    const res = await request(`/sentry?connectionId=${connectionId}`, {
      method: "DELETE",
    })

    expect(res.status).toBe(204)
    expect(await storedConfig(connectionId)).toBeUndefined()
    expect(
      await getSystemDb()
        .select()
        .from(connectionDirectory)
        .where(eq(connectionDirectory.connectionId, connectionId)),
    ).toEqual([])
  })

  it("answers 404 when an admin of another org names this connection, and changes nothing", async () => {
    const { connectionId } = (await (
      await connect({ organizationSlug: "acme", apiToken: GOOD_TOKEN })
    ).json()) as { connectionId: string }
    const before = await storedConfig(connectionId)
    const asOther = (path: string, init?: RequestInit) =>
      requestAs(otherSeed, path, init)

    const responses = [
      await asOther(`/sentry/status?connectionId=${connectionId}`),
      await asOther(`/sentry/projects?connectionId=${connectionId}`),
      await asOther("/sentry", {
        method: "POST",
        body: JSON.stringify({
          connectionId,
          organizationSlug: "acme",
          apiToken: GOOD_TOKEN,
          clientSecret: CLIENT_SECRET,
        }),
      }),
      await asOther(`/sentry?connectionId=${connectionId}`, {
        method: "DELETE",
      }),
    ]

    expect(responses.map((res) => res.status)).toEqual([404, 404, 404, 404])
    expect(await storedConfig(connectionId)).toEqual(before)
    expect(
      await getSystemDb()
        .select()
        .from(connectionDirectory)
        .where(eq(connectionDirectory.connectionId, connectionId)),
    ).toHaveLength(1)
  })

  // A personal key gets a session with the role of its user, so only the
  // admin gate stops it (403). REST routes do not accept an org key at all
  // (401). Neither key may save a connection.
  it.each([
    ["an org API key", () => seed.orgApiKey, 401],
    ["a personal API key", () => seed.personalApiKey, 403],
  ])("refuses %s on the connect route", async (_name, key, status) => {
    const before = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )
    const res = await createApp().request(
      `http://backend.test/${seed.orgSlug}/api/v1/connectors/sentry`,
      {
        method: "POST",
        headers: {
          "x-api-key": key(),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          organizationSlug: "acme",
          apiToken: GOOD_TOKEN,
          clientSecret: CLIENT_SECRET,
        }),
      },
    )
    expect(res.status).toBe(status)
    const after = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )
    expect(after).toHaveLength(before.length)
  })

  it("refuses an org member who is not an admin", async () => {
    await setRole("member")
    try {
      const res = await connect({
        organizationSlug: "acme",
        apiToken: GOOD_TOKEN,
      })
      expect(res.status).toBe(403)
    } finally {
      await setRole("owner")
    }
  })
})
