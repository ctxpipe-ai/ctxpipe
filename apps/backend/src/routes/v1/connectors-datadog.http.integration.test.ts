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
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { markDatadogConnectionRevoked } from "../../models/datadog-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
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

const GOOD_TOKEN = "ddsat_good_token_fixture"
const NEW_TOKEN = "ddsat_new_token_fixture"
/** The Datadog organization of a token on a site, or undefined. */
const orgOf = (request: Request) => {
  const token = request.headers.get("authorization")?.replace("Bearer ", "")
  const { hostname } = new URL(request.url)
  if (hostname !== "api.datadoghq.eu") return undefined
  if (token === GOOD_TOKEN || token === NEW_TOKEN) return "org-1"
  return token === "ddsat_other_org" ? "org-2" : undefined
}
const guarded =
  (answer: (org: string) => object) =>
  ({ request }: { request: Request }) => {
    const org = orgOf(request)
    return org
      ? HttpResponse.json(answer(org))
      : HttpResponse.json({ errors: ["Forbidden"] }, { status: 403 })
  }

const server = useMswServer(
  http.get(
    "https://*/api/v2/validate_keys",
    guarded(() => ({ status: "ok" })),
  ),
  http.get(
    "https://*/api/v2/current_user",
    guarded((org) => ({
      data: {
        attributes: { email: "person@example.com" },
        relationships: { org: { data: { id: org, type: "orgs" } } },
      },
      included: [{ id: org, type: "orgs", attributes: { name: "Acme Obs" } }],
    })),
  ),
  http.get(
    "https://*/api/v2/catalog/entity",
    guarded(() => ({
      data: [
        {
          id: "e1",
          attributes: { kind: "service", name: "checkout", owner: "payments" },
        },
      ],
    })),
  ),
  http.get(
    "https://*/api/v1/monitor",
    guarded(() => []),
  ),
  http.get(
    "https://*/api/v1/slo",
    guarded(() => ({ data: [] })),
  ),
  http.get(
    "https://*/api/v1/notebooks",
    guarded(() => ({ data: [{ id: 42, attributes: { name: "Runbook" } }] })),
  ),
)

describe("Datadog connector routes (Postgres + msw)", () => {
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
  const post = (body: object, who = seed) =>
    requestAs(who, "/datadog", { method: "POST", body: JSON.stringify(body) })
  const good = { site: "datadoghq.eu", accessToken: GOOD_TOKEN }
  const connect = async () => {
    const res = await post(good)
    expect(res.status).toBe(200)
    return ((await res.json()) as { connectionId: string }).connectionId
  }
  const rows = () =>
    withOrgDbContext(seed.orgId, (db) =>
      db.select().from(connections).where(eq(connections.orgId, seed.orgId)),
    )
  const configOf = async (id: string) =>
    (await rows()).find((row) => row.id === id)?.config
  const syncRuns = async (connectionId: string) =>
    (
      await getSystemDb().execute(
        sql`select id from openworkflow.workflow_runs where input->>'connectionId' = ${connectionId}`,
      )
    ).rows.length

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

    expect(JSON.stringify(await rows())).not.toMatch(
      /good_token|person@example/,
    )
    const status = await requestAs(
      seed,
      `/datadog/status?connectionId=${connectionId}`,
    )
    expect(await status.json()).toEqual({
      status: "installed",
      site: "datadoghq.eu",
      organizationName: "Acme Obs",
    })
    expect(await (await requestAs(seed, "")).json()).toMatchObject({
      items: [
        {
          id: connectionId,
          type: "datadog",
          displayName: "Acme Obs",
          status: "connected",
        },
      ],
    })
  })

  it.each([
    ["a wrong token", { ...good, accessToken: "ddsat_bad" }, /on this site/],
    ["a wrong site", { ...good, site: "us3.datadoghq.com" }, /on this site/],
    ["an application key", { ...good, accessToken: "ddapp_x" }, /ddsat_/],
    [
      "a token with a line break",
      { ...good, accessToken: "ddsat_a\nddsat_b" },
      /ddsat_ or/,
    ],
  ])(
    "refuses %s, saves nothing, and does not repeat the value",
    async (_name, body, reason) => {
      const before = await rows()
      const res = await post(body)
      expect(res.status).toBe(400)
      const { error } = (await res.json()) as { error: string }
      expect(error).toMatch(reason)
      expect(error).not.toContain(body.accessToken)
      expect(await rows()).toHaveLength(before.length)
    },
  )

  it("sends no request for a site that is not in the list", async () => {
    let requests = 0
    server.use(
      http.all("https://*", () => {
        requests += 1
        return HttpResponse.json({})
      }),
    )
    for (const site of [
      "evil.example",
      "datadoghq.eu.evil.example",
      "ddog-gov.com",
    ])
      expect((await post({ ...good, site })).status).toBe(400)
    expect(requests).toBe(0)
  })

  it("lists the catalog, and marks the connection revoked when Datadog refuses the token", async () => {
    const connectionId = await connect()
    const catalog = () =>
      requestAs(seed, `/datadog/catalog?connectionId=${connectionId}`)
    expect(await (await catalog()).json()).toEqual({
      teams: ["payments"],
      services: ["checkout"],
      notebooks: [{ id: 42, name: "Runbook" }],
      truncated: false,
    })

    // The scope was taken from the token later: the token still works.
    server.use(
      http.get("https://*/api/v1/notebooks", () =>
        HttpResponse.json({}, { status: 403 }),
      ),
    )
    const noScope = await catalog()
    expect(noScope.status).toBe(400)
    expect(await noScope.json()).toEqual({
      error: expect.stringContaining("the scope notebooks_read"),
    })
    expect(await configOf(connectionId)).toMatchObject({ status: "installed" })

    server.use(
      http.all("https://api.datadoghq.eu/*", () =>
        HttpResponse.json({}, { status: 401 }),
      ),
    )
    const refused = await catalog()
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: "Datadog does not accept the saved token. Reconnect Datadog.",
    })
    expect(await configOf(connectionId)).toMatchObject({ status: "revoked" })
  })

  it("starts a sync at once after a reconnect, also for a source that the old token could not read", async () => {
    const connectionId = await connect()
    const workspaceId = generateObjectId("ws")
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "dd-resume",
        displayName: "Resume",
        workspaceRepositoryUrl: "https://github.com/acme/dd-resume",
        desiredDefaultBranch: "main",
      }),
    )
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: [
        {
          sourceKey: "sources/datadog/prod.md",
          provider: "datadog",
          connectionId,
          scope: { teams: ["payments"] },
          status: "out_of_access",
          statusDetail: "Reconnect Datadog",
        },
      ],
    })
    const { accessTokenEnc } = (await configOf(connectionId)) as {
      accessTokenEnc: string
    }
    await markDatadogConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      accessTokenEnc,
    })
    expect(await syncRuns(connectionId)).toBe(0)

    const res = await post({ ...good, accessToken: NEW_TOKEN, connectionId })

    expect(res.status).toBe(200)
    expect(await configOf(connectionId)).toMatchObject({ status: "installed" })
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    expect(row).toMatchObject({ status: "ok", statusDetail: null })
    expect(await syncRuns(connectionId)).toBe(1)

    // A late refusal of the old token does not revoke the new one.
    await markDatadogConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      accessTokenEnc,
    })
    expect(await configOf(connectionId)).toMatchObject({ status: "installed" })
  })

  it("refuses a reconnect with a token of another Datadog organization", async () => {
    const connectionId = await connect()
    const before = await configOf(connectionId)
    const res = await post({
      ...good,
      accessToken: "ddsat_other_org",
      connectionId,
    })
    expect(res.status).toBe(409)
    expect(await configOf(connectionId)).toEqual(before)
  })

  it("answers 404 when an admin of another organization names this connection, and changes nothing", async () => {
    const connectionId = await connect()
    const before = await configOf(connectionId)
    const responses = [
      await requestAs(
        otherSeed,
        `/datadog/status?connectionId=${connectionId}`,
      ),
      await requestAs(
        otherSeed,
        `/datadog/catalog?connectionId=${connectionId}`,
      ),
      await post({ ...good, connectionId }, otherSeed),
      await requestAs(otherSeed, `/datadog?connectionId=${connectionId}`, {
        method: "DELETE",
      }),
    ]
    expect(responses.map((res) => res.status)).toEqual([404, 404, 404, 404])
    expect(await configOf(connectionId)).toEqual(before)
  })

  it("removes the connection and its directory row", async () => {
    const connectionId = await connect()
    const res = await requestAs(seed, `/datadog?connectionId=${connectionId}`, {
      method: "DELETE",
    })
    expect(res.status).toBe(204)
    expect(await configOf(connectionId)).toBeUndefined()
    expect(
      await getSystemDb()
        .select()
        .from(connectionDirectory)
        .where(eq(connectionDirectory.connectionId, connectionId)),
    ).toEqual([])
  })

  it("refuses an organization member who is not an admin", async () => {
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
      expect((await post(good)).status).toBe(403)
    } finally {
      await setRole("owner")
    }
  })
})
