import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq, sql } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  beforeEach,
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
import {
  getGranolaWebhookTarget,
  markGranolaConnectionRevoked,
} from "../../models/granola-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import {
  GRANOLA_FOLDER,
  GRANOLA_OTHER_FOLDER,
  GRANOLA_SUBFOLDER,
  granolaApiFolder,
} from "../../test/granola-fixture.js"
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

const GOOD_KEY = "grn_good_fixture"
const SECRET = `whsec_${Buffer.from("granola-route-key").toString("base64")}`

/** The Granola workspace that msw serves. */
const granola = {
  folders: [] as object[],
  /** A status for each request, for example 401 after an admin revokes the key. */
  status: null as number | null,
}

const server = setupServer(
  http.get("https://public-api.granola.ai/v1/folders", ({ request }) => {
    if (request.headers.get("authorization") !== `Bearer ${GOOD_KEY}`)
      return HttpResponse.json({ code: "INVALID_API_KEY" }, { status: 401 })
    if (granola.status)
      return HttpResponse.json({ code: "ERROR" }, { status: granola.status })
    return HttpResponse.json({
      folders: granola.folders,
      hasMore: false,
      cursor: null,
    })
  }),
)

describe("Granola connector routes (Postgres + msw)", () => {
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

  const request = (
    path: string,
    init: RequestInit = {},
    as: SeededOrg = seed,
  ) =>
    createApp().request(
      `http://backend.test/${as.orgSlug}/api/v1/connectors${path}`,
      {
        ...init,
        headers: {
          cookie: as.cookie,
          "content-type": "application/json",
          ...init.headers,
        },
      },
    )

  const connect = (body: Record<string, unknown>) =>
    request("/granola", { method: "POST", body: JSON.stringify(body) })

  const connected = async () => {
    const res = await connect({ workspaceName: "Acme", apiKey: GOOD_KEY })
    expect(res.status).toBe(200)
    return (await res.json()) as { connectionId: string }
  }

  const status = async (connectionId: string) =>
    (await (
      await request(`/granola/status?connectionId=${connectionId}`)
    ).json()) as Record<string, unknown>

  async function storedConfig(connectionId: string) {
    const [row] = await withOrgDbContext(seed.orgId, (db) =>
      db
        .select({ config: connections.config })
        .from(connections)
        .where(eq(connections.id, connectionId)),
    )
    return row?.config
  }

  const connectionCount = async () =>
    (
      await withOrgDbContext(seed.orgId, (db) =>
        db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
      )
    ).length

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
    server.listen({ onUnhandledFrame: "bypass" })
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  beforeEach(() => {
    granola.folders = [
      granolaApiFolder(),
      granolaApiFolder({
        id: GRANOLA_SUBFOLDER,
        name: "Weekly",
        parent_folder_id: GRANOLA_FOLDER,
      }),
    ]
    granola.status = null
  })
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
      // cleanupSeededOrg closes the pool, so open it again for the next seed.
      initDb(process.env.DATABASE_URL ?? "")
      if (cleaned) await cleanupSeededOrg(cleaned)
    }
    vi.unstubAllEnvs()
  })

  async function sourceRuns(connectionId: string) {
    return (
      await getSystemDb().execute(
        sql`select input->>'manual' as "manual" from openworkflow.workflow_runs where workflow_name = 'workspace-sources-sync' and input->>'connectionId' = ${connectionId}`,
      )
    ).rows
  }

  const saveSecret = (body: Record<string, unknown>, as?: SeededOrg) =>
    request(
      "/granola/webhook-secret",
      { method: "PUT", body: JSON.stringify(body) },
      as,
    )

  it("connects with a checked key, and stores the secrets encrypted", async () => {
    const { connectionId } = await connected()
    expect(await status(connectionId)).toEqual({
      status: "installed",
      workspaceName: "Acme",
      webhookUrl: `${env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/granola/${connectionId}`,
      webhookConfigured: false,
      problem: null,
    })
    // A new connection has no sources, so there is nothing to sync.
    expect(await sourceRuns(connectionId)).toEqual([])

    expect(
      (await saveSecret({ connectionId, webhookSecret: SECRET })).status,
    ).toBe(204)

    expect(await status(connectionId)).toMatchObject({
      webhookConfigured: true,
    })
    expect(
      (await getGranolaWebhookTarget(connectionId, env))?.webhookSecret,
    ).toBe(SECRET)
    const stored = JSON.stringify(await storedConfig(connectionId))
    expect(stored).not.toContain(GOOD_KEY)
    expect(stored).not.toContain(SECRET)
    const list = (await (await request("")).json()) as { items: unknown[] }
    expect(list.items).toContainEqual(
      expect.objectContaining({
        id: connectionId,
        type: "granola",
        displayName: "Acme",
        status: "connected",
      }),
    )
  })

  it.each([
    ["a wrong key", { apiKey: "wrong" }, null, "does not accept this API key"],
    ["no name", { workspaceName: undefined }, null, "Enter the name"],
    ["a key that cannot list", {}, 404, "cannot list folders"],
    ["a plan that is not active", {}, 403, "plan is active"],
    ["a rate limit that does not end", {}, 429, "too many requests"],
  ])(
    "gives the reason for %s, and saves nothing",
    async (_name, body, granolaStatus, reason) => {
      const before = await connectionCount()
      granola.status = granolaStatus
      const res = await connect({
        workspaceName: "Acme",
        apiKey: GOOD_KEY,
        ...body,
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: expect.stringContaining(reason),
      })
      expect(await connectionCount()).toBe(before)
    },
  )

  it("connects a workspace that has no folders yet", async () => {
    granola.folders = []
    const { connectionId } = await connected()
    const res = await request(`/granola/folders?connectionId=${connectionId}`)
    expect(await res.json()).toEqual({ items: [] })
  })

  it("refuses a key with a line break, and does not repeat it", async () => {
    const res = await connect({ apiKey: "grn_first\nsecond" })
    expect(res.status).toBe(400)
    const { error } = (await res.json()) as { error: string }
    expect(error).toContain("Paste the API key")
    expect(error).not.toMatch(/grn_first|second/)
  })

  it("refuses a text that is not a signing secret, and does not repeat it", async () => {
    const { connectionId } = await connected()
    const res = await saveSecret({ connectionId, webhookSecret: "my-secret" })
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain("whsec_")
    expect(text).not.toContain("my-secret")
  })

  it("syncs at once on a reconnect, keeps the signing secret, and keeps the name", async () => {
    const { connectionId } = await connected()
    await saveSecret({ connectionId, webhookSecret: SECRET })
    await markGranolaConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      apiKeyEnc: String((await storedConfig(connectionId))?.apiKeyEnc),
    })
    expect(await status(connectionId)).toMatchObject({ status: "revoked" })

    expect((await connect({ connectionId, apiKey: GOOD_KEY })).status).toBe(200)

    expect(await status(connectionId)).toMatchObject({
      status: "installed",
      webhookConfigured: true,
    })
    expect(await sourceRuns(connectionId)).toEqual([{ manual: "true" }])

    expect(await status(connectionId)).toMatchObject({ workspaceName: "Acme" })
  })

  it("refuses a reconnect with a key that reads none of the selected folders", async () => {
    const { connectionId } = await connected()
    const workspaceId = `ws_granola_${seed.orgId}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "granola-reconnect",
        displayName: "Docs",
        workspaceRepositoryUrl: `https://github.com/acme/${seed.orgId}.git`,
        desiredDefaultBranch: "main",
      }),
    )
    try {
      await replaceWorkspaceSourceRows({
        orgId: seed.orgId,
        workspaceId,
        revision: "a".repeat(40),
        rows: [
          {
            sourceKey: "granola",
            provider: "granola",
            connectionId,
            scope: { folders: [GRANOLA_FOLDER] },
            status: "ok",
            statusDetail: null,
          },
        ],
      })
      const before = await storedConfig(connectionId)
      granola.folders = [granolaApiFolder({ id: GRANOLA_OTHER_FOLDER })]
      const res = await connect({ connectionId, apiKey: GOOD_KEY })
      expect(res.status).toBe(409)
      expect(await storedConfig(connectionId)).toEqual(before)
      expect(await sourceRuns(connectionId)).toEqual([])

      granola.folders.push(granolaApiFolder())
      expect((await connect({ connectionId, apiKey: GOOD_KEY })).status).toBe(
        200,
      )
    } finally {
      await withOrgDbContext(seed.orgId, (db) =>
        db.delete(workspaces).where(eq(workspaces.id, workspaceId)),
      )
    }
  })

  it("lists the folders for the scope picker, with their parents", async () => {
    const { connectionId } = await connected()
    const res = await request(`/granola/folders?connectionId=${connectionId}`)
    expect(await res.json()).toEqual({
      items: [
        { id: GRANOLA_FOLDER, name: "Product decisions", parentId: null },
        { id: GRANOLA_SUBFOLDER, name: "Weekly", parentId: GRANOLA_FOLDER },
      ],
    })
  })

  it("needs a reconnect when Granola refuses the key later", async () => {
    const { connectionId } = await connected()
    granola.status = 401
    const res = await request(`/granola/folders?connectionId=${connectionId}`)
    expect(res.status).toBe(400)
    const list = (await (await request("")).json()) as { items: unknown[] }
    expect(list.items).toContainEqual(
      expect.objectContaining({ id: connectionId, status: "needs_reconnect" }),
    )
  })

  it("says why Granola refuses a request, and stays connected", async () => {
    const { connectionId } = await connected()
    granola.status = 403
    const res = await request(`/granola/folders?connectionId=${connectionId}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: expect.stringContaining("IP allowlist"),
    })
    expect(await status(connectionId)).toMatchObject({ status: "installed" })
  })

  it("removes the connection and its directory row", async () => {
    const { connectionId } = await connected()
    const res = await request(`/granola?connectionId=${connectionId}`, {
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
    expect(await getGranolaWebhookTarget(connectionId, env)).toBeUndefined()
  })

  it("gives an admin of another org 404 for a connection of this org, and changes nothing", async () => {
    const { connectionId } = await connected()
    const query = `connectionId=${connectionId}`
    const before = await storedConfig(connectionId)

    const responses = [
      await request(`/granola/status?${query}`, {}, otherSeed),
      await request(`/granola/folders?${query}`, {}, otherSeed),
      await request(`/granola?${query}`, { method: "DELETE" }, otherSeed),
      await saveSecret({ connectionId, webhookSecret: SECRET }, otherSeed),
      await request(
        "/granola",
        {
          method: "POST",
          body: JSON.stringify({ connectionId, apiKey: GOOD_KEY }),
        },
        otherSeed,
      ),
    ]

    for (const res of responses) {
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({
        error: "Unknown Granola connection",
      })
    }
    expect(await storedConfig(connectionId)).toEqual(before)
    expect(await sourceRuns(connectionId)).toEqual([])
  })

  // A personal key gets a session with the role of its user, so only the
  // admin gate stops it (403). REST routes do not accept an org key at all
  // (401). Neither key may save a connection.
  it.each([
    ["an org API key", () => seed.orgApiKey, 401],
    ["a personal API key", () => seed.personalApiKey, 403],
  ])("refuses %s on the connect route", async (_name, key, status) => {
    const before = await connectionCount()
    const res = await createApp().request(
      `http://backend.test/${seed.orgSlug}/api/v1/connectors/granola`,
      {
        method: "POST",
        headers: { "x-api-key": key(), "content-type": "application/json" },
        body: JSON.stringify({ workspaceName: "Acme", apiKey: GOOD_KEY }),
      },
    )
    expect(res.status).toBe(status)
    expect(await connectionCount()).toBe(before)
  })

  it("refuses an org member who is not an admin", async () => {
    await setRole("member")
    try {
      expect(
        (await connect({ workspaceName: "Acme", apiKey: GOOD_KEY })).status,
      ).toBe(403)
    } finally {
      await setRole("owner")
    }
  })
})
