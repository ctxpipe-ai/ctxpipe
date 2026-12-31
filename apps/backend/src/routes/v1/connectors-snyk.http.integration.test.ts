import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq } from "drizzle-orm"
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

const API = "https://api.eu.snyk.io"
const GOOD_TOKEN = "snyk-good-token-fixture"
const ORG = "0a000000-0000-4000-8000-00000000000a"
const PROJECT = "0b000000-0000-4000-8000-000000000001"

/** The answer for the good token, else the 401 of Snyk. */
const forToken = (request: Request, body: object) =>
  request.headers.get("authorization") === `token ${GOOD_TOKEN}`
    ? HttpResponse.json(body)
    : HttpResponse.json(
        { errors: [{ detail: "vendor text" }] },
        { status: 401 },
      )

const server = useMswServer(
  http.get(`${API}/rest/orgs`, ({ request }) =>
    forToken(request, {
      data: [{ id: ORG, attributes: { name: "Acme", slug: "acme" } }],
    }),
  ),
  http.get(`${API}/rest/orgs/${ORG}/projects`, ({ request }) =>
    forToken(request, {
      data: [{ id: PROJECT, attributes: { name: "acme/web:package.json" } }],
    }),
  ),
  http.get(`${API}/rest/orgs/${ORG}/issues`, ({ request }) =>
    forToken(request, { data: [] }),
  ),
)

describe("Snyk connector routes (Postgres + msw)", () => {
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

  const post = (body: Record<string, unknown>, who = seed) =>
    requestAs(who, "/snyk", { method: "POST", body: JSON.stringify(body) })
  const connect = (over: Record<string, unknown> = {}) =>
    post({ region: "SNYK-EU-01", apiToken: GOOD_TOKEN, ...over })
  const connected = async () =>
    ((await (await connect()).json()) as { connectionId: string }).connectionId
  const connectionCount = async () =>
    (
      await withOrgDbContext(seed.orgId, (db) =>
        db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
      )
    ).length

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
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  afterAll(async () => {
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

  it("connects with a checked token, stores it encrypted, and shows no secret", async () => {
    const res = await connect()

    expect(res.status).toBe(200)
    const { connectionId } = (await res.json()) as { connectionId: string }
    expect(JSON.stringify(await storedConfig(connectionId))).not.toContain(
      GOOD_TOKEN,
    )
    const list = await (await request("")).text()
    expect(JSON.parse(list)).toMatchObject({
      items: [{ id: connectionId, type: "snyk", displayName: "Acme" }],
    })
    const status = await request(`/snyk/status?connectionId=${connectionId}`)
    expect(await status.json()).toEqual({
      status: "installed",
      region: "SNYK-EU-01",
    })
  })

  it.each([
    [
      "a token that Snyk refuses",
      { apiToken: "bad" },
      /does not accept this token.*SNYK-EU-01.*Enterprise plan.*View Ignores/,
    ],
    ["a token with a space", { apiToken: "a b" }, /with no spaces/],
    [
      "a region that is not in the list",
      { region: "https://evil.test" },
      /Invalid/,
    ],
  ])(
    "gives a reason for %s, and saves nothing",
    async (_name, over, reason) => {
      const before = await connectionCount()
      const res = await connect(over)
      expect(res.status).toBe(400)
      const { error } = (await res.json()) as { error: string }
      expect(error).toMatch(reason)
      expect(error).not.toContain("vendor text")
      expect(await connectionCount()).toBe(before)
    },
  )

  it.each([
    "Acme ada@example.com password: hunter2",
    "password:hunter2",
    "api_token:hunter2.x",
    "secret:package.json-hunter2",
  ])(
    "shows the members no private part of the Snyk organization name %s",
    async (name) => {
      server.use(
        http.get(`${API}/rest/orgs`, () =>
          HttpResponse.json({
            data: [{ id: ORG, attributes: { name, slug: "acme" } }],
          }),
        ),
      )
      const connectionId = await connected()
      const list = await (await request("")).text()
      expect(list).toContain(connectionId)
      expect(list).toContain("removed]")
      const stored = JSON.stringify(await storedConfig(connectionId))
      expect(list + stored).not.toMatch(/ada@example|hunter2/)
    },
  )

  it("lists the organizations and the projects for the scope picker", async () => {
    const connectionId = await connected()
    const get = async (path: string) =>
      (await request(`/snyk/${path}connectionId=${connectionId}`)).json()

    expect(await get("organizations?")).toEqual({
      items: [{ id: ORG, name: "Acme" }],
      truncated: false,
    })
    expect(await get(`projects?organizationId=${ORG}&`)).toEqual({
      items: [{ id: PROJECT, name: "acme/web:package.json" }],
      truncated: false,
    })
  })

  it("asks for a reconnect when the token ended, and a new token repairs the connection", async () => {
    const connectionId = await connected()
    server.use(
      http.get(`${API}/rest/orgs`, () =>
        HttpResponse.json({}, { status: 401 }),
      ),
    )
    const list = await request(
      `/snyk/organizations?connectionId=${connectionId}`,
    )
    expect(list.status).toBe(400)
    expect(await list.json()).toEqual({
      error: expect.stringMatching(
        /saved token.*SNYK-EU-01.*Enterprise plan.*View Ignores.*reconnect Snyk/,
      ),
    })
    const rowOf = async () =>
      (
        (await (await request("")).json()) as {
          items: Array<{ id: string; status: string }>
        }
      ).items.find(({ id }) => id === connectionId)?.status
    expect(await rowOf()).toBe("needs_reconnect")

    server.resetHandlers()
    expect((await connect({ connectionId })).status).toBe(200)
    expect(await rowOf()).toBe("connected")
  })

  it("does not move a connection to another region", async () => {
    const connectionId = await connected()
    const US = "https://api.snyk.io"
    server.use(
      http.get(`${US}/rest/orgs`, () =>
        HttpResponse.json({
          data: [{ id: ORG, attributes: { name: "Acme", slug: "acme" } }],
        }),
      ),
      http.get(`${US}/rest/orgs/${ORG}/projects`, () =>
        HttpResponse.json({ data: [] }),
      ),
      http.get(`${US}/rest/orgs/${ORG}/issues`, () =>
        HttpResponse.json({ data: [] }),
      ),
    )
    const before = await storedConfig(connectionId)
    const res = await connect({ connectionId, region: "SNYK-US-01" })
    expect(res.status).toBe(409)
    expect(await storedConfig(connectionId)).toEqual(before)
  })

  it("removes the connection and its directory row", async () => {
    const connectionId = await connected()
    const res = await request(`/snyk?connectionId=${connectionId}`, {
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
    const connectionId = await connected()
    const before = await storedConfig(connectionId)
    const responses = [
      await requestAs(otherSeed, `/snyk/status?connectionId=${connectionId}`),
      await requestAs(
        otherSeed,
        `/snyk/organizations?connectionId=${connectionId}`,
      ),
      await requestAs(
        otherSeed,
        `/snyk/projects?connectionId=${connectionId}&organizationId=${ORG}`,
      ),
      await post(
        { connectionId, region: "SNYK-EU-01", apiToken: GOOD_TOKEN },
        otherSeed,
      ),
      await requestAs(otherSeed, `/snyk?connectionId=${connectionId}`, {
        method: "DELETE",
      }),
    ]
    expect(responses.map((res) => res.status)).toEqual([
      404, 404, 404, 404, 404,
    ])
    expect(await storedConfig(connectionId)).toEqual(before)
  })

  it("refuses an org member who is not an admin", async () => {
    await setRole("member")
    try {
      expect((await connect()).status).toBe(403)
    } finally {
      await setRole("owner")
    }
  })
})
