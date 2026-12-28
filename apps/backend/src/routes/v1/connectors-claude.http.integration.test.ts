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

const KEY = "sk-ant-api01-good-fixture"
const NEW_KEY = "sk-ant-api01-new-fixture"
/** A key of another Claude organization: a good key that sees other data. */
const FOREIGN_KEY = "sk-ant-api01-foreign-fixture"
const ORG = "a1b2c3d4-e5f6-4789-a012-3456789abcde"
const SECOND_ORG = "b1b2c3d4-e5f6-4789-a012-3456789abcde"

const claude = {
  /** Each page is private artifacts, and one more page follows. */
  privatePages: 0,
  /** An HTTP status for each request, as after an admin deletes the key. */
  status: null as number | null,
  requests: [] as string[],
}

const artifact = (
  id: string,
  name: string | null,
  mode: string,
  org = ORG,
) => ({
  id,
  artifact_type: "code",
  name,
  organization_uuid: org,
  owner_user_id: "user_01Owner",
  published_version_id: "1",
  read_mode: mode,
  updated_at: null,
  user: { id: "user_01Owner", email_address: "owner@example.com" },
  versions: [],
})

const server = setupServer(
  http.all("https://api.anthropic.com/*", ({ request }) => {
    const url = new URL(request.url)
    claude.requests.push(`${request.method} ${url.pathname}`)
    if (claude.status)
      return HttpResponse.json(
        { error: { type: "any", message: "vendor text" } },
        { status: claude.status },
      )
    const from = Number(url.searchParams.get("page") ?? 0)
    const orgs = url.searchParams.getAll("organization_ids[]")
    if (from < claude.privatePages)
      return HttpResponse.json({
        data: orgs.length
          ? []
          : [artifact("cart_3", "Private salary list", "owner")],
        has_more: true,
        next_page: String(from + 1),
      })
    const key = request.headers.get("x-api-key")
    const all =
      key === FOREIGN_KEY
        ? [artifact("cart_9", "Foreign", "org", SECOND_ORG)]
        : [
            artifact("cart_2", "Runbook", "org"),
            artifact("cart_3", "Private salary list", "owner"),
            artifact("cart_4", null, "org", SECOND_ORG),
            artifact("cart_1", "Design", "org"),
          ]
    return HttpResponse.json({
      data: all.filter(
        (a) => !orgs.length || orgs.includes(a.organization_uuid),
      ),
      has_more: false,
      next_page: null,
    })
  }),
)

describe("Claude connector routes (Postgres + msw)", () => {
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

  const request = (path: string, init: RequestInit = {}, as = seed) =>
    createApp().request(
      `http://backend.test/${as.orgSlug}/api/v1/connectors${path}`,
      {
        ...init,
        headers: { cookie: as.cookie, "content-type": "application/json" },
      },
    )
  const connect = (body: Record<string, unknown>, as = seed) =>
    request("/claude", { method: "POST", body: JSON.stringify(body) }, as)
  const connected = async () => {
    const res = await connect({ apiKey: KEY })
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

  /** A Workspace with one Claude source. */
  async function addSource(
    connectionId: string,
    slug: string,
    status: "ok" | "out_of_access",
    organization = ORG,
  ) {
    const workspaceId = generateObjectId("ws")
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug,
        displayName: slug,
        workspaceRepositoryUrl: `https://github.com/acme/${slug}`,
        desiredDefaultBranch: "main",
      }),
    )
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: "a".repeat(40),
      rows: [
        {
          sourceKey: "sources/claude/design.md",
          provider: "claude",
          connectionId,
          scope: { organization },
          status,
          statusDetail: status === "ok" ? null : "Reconnect Claude",
        },
      ],
    })
    return workspaceId
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    server.listen({ onUnhandledFrame: "bypass" })
    seed = await seedOrg()
    otherSeed = await seedOrg()
  })
  afterEach(() => {
    claude.status = null
    claude.privatePages = 0
    claude.requests.length = 0
  })
  afterAll(async () => {
    server.close()
    for (const cleaned of [otherSeed, seed]) {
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

  it("connects with a checked key, stores it encrypted, and never gives it back", async () => {
    const connectionId = await connected()

    const stored = JSON.stringify(await configOf(connectionId))
    expect(stored).toContain("apiKeyEnc")
    expect(stored).not.toContain(KEY)
    const query = `?connectionId=${connectionId}`
    const answers = await Promise.all(
      ["", `/claude/catalog${query}`].map(async (path) =>
        (await request(path)).text(),
      ),
    )
    expect(answers.join()).toContain(connectionId)
    expect(answers.join()).not.toContain("sk-ant")
    expect(new Set(claude.requests)).toEqual(
      new Set(["GET /v1/compliance/apps/code/artifacts"]),
    )
  })

  it("lists the shared artifacts of each organization, and nothing of a private one", async () => {
    const connectionId = await connected()
    const res = await request(`/claude/catalog?connectionId=${connectionId}`)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({
      organizations: [
        {
          id: ORG,
          artifacts: [
            { id: "cart_1", name: "Design" },
            { id: "cart_2", name: "Runbook" },
          ],
        },
        {
          id: SECOND_ORG,
          artifacts: [{ id: "cart_4", name: "Untitled artifact" }],
        },
      ],
      next: null,
    })
    expect(text).not.toMatch(/salary|cart_3|owner/)
  })

  it("gives the list in parts, so that a large account hides no artifact", async () => {
    const connectionId = await connected()
    claude.privatePages = 25
    const part = async (cursor: string) =>
      (await (
        await request(`/claude/catalog?connectionId=${connectionId}${cursor}`)
      ).json()) as { organizations: unknown[]; next: string | null }
    const first = await part("")
    expect(first).toEqual({
      organizations: [{ id: ORG, artifacts: [] }],
      next: "20",
    })
    const second = await part(`&cursor=${first.next}`)
    expect(second.organizations).toHaveLength(2)
    expect(second.next).toBeNull()
  })

  it.each([
    ["a Claude API key", "sk-ant-api03-fixture", "Compliance Access Key"],
    ["a Console Admin API key", "sk-ant-admin01-fixture", "does not work"],
    ["a key with a line break", `${KEY}\nx`, "Compliance Access Key"],
  ])("refuses %s and sends it nowhere", async (_name, apiKey, message) => {
    const before = (await rows()).length
    const res = await connect({ apiKey })
    expect(res.status).toBe(400)
    const { error } = (await res.json()) as { error: string }
    expect(error).toContain(message)
    expect(claude.requests).toEqual([])
    expect(await rows()).toHaveLength(before)
  })

  it.each([
    [401, "does not accept this key"],
    [403, "read:compliance_user_data"],
    [400, "Turn on the Compliance API"],
    [429, "Try again in one minute"],
  ])(
    "gives the reason for status %s, and saves nothing",
    async (status, message) => {
      const before = (await rows()).length
      claude.status = status
      const res = await connect({ apiKey: KEY })
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toContain(message)
      expect(text).not.toContain("vendor text")
      expect(await rows()).toHaveLength(before)
    },
  )

  it("marks the connection for a reconnect when Claude refuses the saved key", async () => {
    const connectionId = await connected()
    claude.status = 401
    const res = await request(`/claude/catalog?connectionId=${connectionId}`)
    expect(res.status).toBe(400)
    const list = (await (await request("")).json()) as {
      items: Array<{ id: string; status: string }>
    }
    expect(list.items).toContainEqual(
      expect.objectContaining({ id: connectionId, status: "needs_reconnect" }),
    )
  })

  it("starts a sync at once after a reconnect, also for a source that the old key could not read", async () => {
    const connectionId = await connected()
    const workspaceId = await addSource(
      connectionId,
      "claude-resume",
      "out_of_access",
    )
    claude.status = 401
    await request(`/claude/catalog?connectionId=${connectionId}`)
    claude.status = null
    expect(await configOf(connectionId)).toMatchObject({ status: "revoked" })
    expect(await syncRuns(connectionId)).toBe(0)

    const res = await connect({ apiKey: NEW_KEY, connectionId })

    expect(res.status).toBe(200)
    expect(await configOf(connectionId)).toMatchObject({ status: "installed" })
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
    })
    expect(row).toMatchObject({ status: "ok", statusDetail: null })
    expect(await syncRuns(connectionId)).toBe(1)
  })

  it("refuses a reconnect with a key of another Claude organization", async () => {
    const connectionId = await connected()
    await addSource(connectionId, "claude-foreign", "ok")
    const before = await configOf(connectionId)
    const res = await connect({ apiKey: FOREIGN_KEY, connectionId })
    expect(res.status).toBe(409)
    expect(await configOf(connectionId)).toEqual(before)
    expect(await syncRuns(connectionId)).toBe(0)
  })

  it("refuses a reconnect with a key that covers only some of the organizations", async () => {
    const connectionId = await connected()
    await addSource(connectionId, "claude-part-one", "ok")
    await addSource(connectionId, "claude-part-two", "ok", SECOND_ORG)
    // The first pages of a large organization do not decide.
    claude.privatePages = 40
    const res = await connect({ apiKey: FOREIGN_KEY, connectionId })
    expect(res.status).toBe(409)
    const { error } = (await res.json()) as { error: string }
    expect(error).toContain(ORG)
    expect(error).not.toContain(SECOND_ORG)
    expect((await connect({ apiKey: NEW_KEY, connectionId })).status).toBe(200)
    expect(await configOf(connectionId)).toMatchObject({
      organizations: { [ORG]: "artifacts", [SECOND_ORG]: "artifacts" },
    })
  })

  it("reconnects when the last sync found an organization with no artifact left", async () => {
    const connectionId = await connected()
    await addSource(connectionId, "claude-empty", "ok")
    await addSource(connectionId, "claude-not-empty", "ok", SECOND_ORG)
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({
          config: sql`jsonb_set(${connections.config}, '{organizations}', ${JSON.stringify({ [ORG]: "empty", [SECOND_ORG]: "artifacts" })}::jsonb)`,
        })
        .where(eq(connections.id, connectionId)),
    )
    // This key gives artifacts of the second organization only.
    const res = await connect({ apiKey: FOREIGN_KEY, connectionId })
    expect(res.status).toBe(200)
    expect(await configOf(connectionId)).toMatchObject({
      organizations: { [ORG]: "empty", [SECOND_ORG]: "artifacts" },
    })
  })

  it("removes the connection and its directory row", async () => {
    const connectionId = await connected()
    const res = await request(`/claude?connectionId=${connectionId}`, {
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

  it("gives an admin of another org 404 for a connection of this org, and changes nothing", async () => {
    const connectionId = await connected()
    const before = await configOf(connectionId)
    claude.requests.length = 0
    const query = `?connectionId=${connectionId}`
    const responses = [
      await request(`/claude/catalog${query}`, {}, otherSeed),
      await request(`/claude${query}`, { method: "DELETE" }, otherSeed),
      await connect({ apiKey: NEW_KEY, connectionId }, otherSeed),
    ]
    expect(responses.map((res) => res.status)).toEqual([404, 404, 404])
    expect(claude.requests).toEqual([])
    expect(await configOf(connectionId)).toEqual(before)
  })

  it("refuses an org member who is not an admin", async () => {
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
      expect((await connect({ apiKey: KEY })).status).toBe(403)
    } finally {
      await setRole("owner")
    }
  })
})
