import { OpenAPIHono } from "@hono/zod-openapi"
import { and, eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { HttpResponse, http } from "msw"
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
import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { connectorOAuthState } from "../../services/connectors/oauth/state.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import { registerV1Routes } from "./index.js"

// registerV1Routes loads the conversation graph, which builds its model at
// import time. The OpenWorkflow client reads its namespace on import.
const namespaceId = vi.hoisted(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  const id = `gdrive_http_${Date.now()}_${Math.random().toString(36).slice(2)}`
  vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", id)
  return id
})

const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"
const PLAN = "1PlanDoc000001"
const OTHER = "1OtherDoc00002"

/** The Google that msw serves. */
const google = {
  accountId: "account-1",
  scope: DRIVE_FILE,
  /** The person took the access away. */
  isRevoked: false,
  unreadable: new Set<string>(),
  tokenBodies: [] as URLSearchParams[],
  issued: 0,
}

const server = setupServer(
  http.post("https://oauth2.googleapis.com/token", async ({ request }) => {
    google.tokenBodies.push(new URLSearchParams(await request.text()))
    if (google.isRevoked)
      return HttpResponse.json({ error: "invalid_grant" }, { status: 400 })
    google.issued += 1
    return HttpResponse.json({
      access_token: `secret-access-${google.issued}`,
      refresh_token: `secret-refresh-${google.issued}`,
      expires_in: 3599,
      scope: google.scope,
    })
  }),
  http.get("https://www.googleapis.com/drive/v3/about", () =>
    google.isRevoked
      ? HttpResponse.json({}, { status: 401 })
      : HttpResponse.json({
          user: {
            permissionId: google.accountId,
            displayName: "Robin Lee robin@example.com",
          },
        }),
  ),
  http.get("https://www.googleapis.com/drive/v3/files/:id", ({ params }) =>
    google.unreadable.has(String(params.id))
      ? HttpResponse.json(
          { error: { errors: [{ reason: "notFound" }] } },
          { status: 404 },
        )
      : HttpResponse.json({
          id: params.id,
          name: `File ${String(params.id)}`,
          mimeType: GOOGLE_DRIVE_MIME_TYPES.document,
          createdTime: "2026-10-01T08:00:00.000Z",
          modifiedTime: "2026-10-14T08:00:00.000Z",
        }),
  ),
)

describe("Google Drive connector routes (Postgres + msw)", () => {
  let seed: SeededOrg
  let otherSeed: SeededOrg
  let backend: BackendPostgres
  const env = parseEnv({
    ...(process.env as Record<string, string | undefined>),
    GOOGLE_DRIVE_CLIENT_ID: "123456789012-abc.apps.googleusercontent.com",
    GOOGLE_DRIVE_CLIENT_SECRET: "secret-client",
    GOOGLE_DRIVE_PICKER_API_KEY: "picker-key",
  })
  const envWithoutApp = parseEnv({
    ...(process.env as Record<string, string | undefined>),
    GOOGLE_DRIVE_CLIENT_ID: "",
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
      {
        ...init,
        headers: {
          cookie: as.cookie,
          "content-type": "application/json",
          ...init.headers,
        },
      },
    )

  /** Starts the flow, and gives the state and the PKCE cookie. */
  async function start(connectionId?: string, as = seed) {
    const res = await request(
      `/google-drive/oauth/start${connectionId ? `?connectionId=${connectionId}` : ""}`,
      {},
      as,
    )
    expect(res.status).toBe(200)
    const { authorizationUrl } = (await res.json()) as {
      authorizationUrl: string
    }
    return {
      state: new URL(authorizationUrl).searchParams.get("state") ?? "",
      cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "",
    }
  }

  const callback = (
    flow: { state: string; cookie: string },
    query: Record<string, string> = { code: "code-1" },
    as = seed,
  ) =>
    createApp().request(
      `http://backend.test/api/v1/integrations/google-drive/callback?${new URLSearchParams({ ...query, state: flow.state })}`,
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

  const pick = (connectionId: string, fileIds: string[], as = seed) =>
    request(
      `/google-drive/files?connectionId=${connectionId}`,
      { method: "POST", body: JSON.stringify({ fileIds }) },
      as,
    )

  const pickerToken = (connectionId: string, as = seed) =>
    request(
      `/google-drive/picker-token?connectionId=${connectionId}`,
      { method: "POST" },
      as,
    )

  /** A Workspace source of the connection that lost its access. */
  async function addLostSource(connectionId: string, slug: string) {
    const workspaceId = `ws_${slug}_${Date.now()}`
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug,
        displayName: slug,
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
          sourceKey: "docs",
          provider: "google-drive",
          connectionId,
          scope: { files: [{ id: PLAN, title: "Plan" }] },
          status: "out_of_access",
          statusDetail: "Lost",
        },
      ],
    })
    return async () =>
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId }))[0]
        ?.status
  }

  const queuedSyncs = async (connectionId: string) =>
    (await backend.listWorkflowRuns({ limit: 1000 })).data.filter(
      (run) =>
        run.workflowName === "workspace-sources-sync" &&
        (run.input as { connectionId?: string }).connectionId === connectionId,
    ).length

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
    google.accountId = "account-1"
    google.scope = DRIVE_FILE
    google.isRevoked = false
    google.unreadable.clear()
    google.tokenBodies.length = 0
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
    const res = await callback(flow)
    const page = await res.text()

    expect(res.status).toBe(200)
    const [row] = await rows()
    expect(page).toContain(row?.id)
    expect(row?.config).toMatchObject({
      accountId: "account-1",
      accountName: "Robin Lee [email removed]",
      ownerUserId: seed.userId,
      status: "installed",
      pickedFiles: [],
    })
    const list = await (await request("")).text()
    expect(JSON.parse(list).items).toMatchObject([
      {
        id: row?.id,
        status: "connected",
        displayName: "Robin Lee [email removed]",
      },
    ])
    for (const text of [page, list, JSON.stringify(row?.config)])
      expect(text).not.toMatch(/secret-|robin@example/)
    // The code goes to Google with the verifier of this browser.
    expect(google.tokenBodies[0]?.get("code_verifier")).toBeTruthy()
  })

  it("saves nothing when the person refuses the consent", async () => {
    const page = await (
      await callback(await start(), { error: "access_denied" })
    ).text()

    expect(page).toContain("You did not give ctxpipe access")
    expect(google.tokenBodies).toEqual([])
    expect(await rows()).toEqual([])
  })

  it.each([
    ["no access to files", "openid"],
    [
      "a broader access",
      `${DRIVE_FILE} https://www.googleapis.com/auth/drive.readonly`,
    ],
  ])("saves nothing when Google gives %s", async (_, scope) => {
    google.scope = scope

    const page = await (await callback(await start())).text()

    expect(page).toContain("did not give ctxpipe access to only the files")
    expect(await rows()).toEqual([])
  })

  it("refuses a callback of another person, another browser or another provider", async () => {
    const flow = await start()
    const linear = connectorOAuthState("linear").create({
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
      // The PKCE cookie of another flow.
      callback({ ...flow, cookie: (await start()).cookie }),
      callback({ ...flow, state: linear.state }),
      callback({ ...flow, state: `${flow.state}x` }),
    ])

    expect(answers.map((res) => res.status)).toEqual([400, 400, 400, 400, 400])
    expect(google.tokenBodies).toEqual([])
    expect(await rows()).toEqual([])
    expect(await rows(otherSeed)).toEqual([])
  })

  it("saves the connection only in the organization that started the flow", async () => {
    // One person is the admin of both organizations.
    await getSystemDb()
      .insert(members)
      .values({
        id: `member_two_${Date.now()}`,
        organizationId: otherSeed.orgId,
        userId: seed.userId,
        role: "admin",
        createdAt: new Date(),
      })
    try {
      const flow = await start(undefined, { ...otherSeed, cookie: seed.cookie })

      expect((await callback(flow)).status).toBe(200)

      expect(await rows()).toEqual([])
      expect(await rows(otherSeed)).toHaveLength(1)
    } finally {
      await getSystemDb()
        .delete(members)
        .where(
          and(
            eq(members.organizationId, otherSeed.orgId),
            eq(members.userId, seed.userId),
          ),
        )
    }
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
      expect((await request("/google-drive/setup")).status).toBe(403)
    } finally {
      await setRole("owner")
    }
    expect(await rows()).toEqual([])
  })

  it("reconnects the same account, keeps the picked files, and starts a sync at once", async () => {
    const connectionId = await connected()
    expect((await pick(connectionId, [PLAN])).status).toBe(200)
    const sourceStatus = await addLostSource(connectionId, "gdrive-reconnect")
    google.isRevoked = true
    expect((await pickerToken(connectionId)).status).toBe(400)
    expect((await rows())[0]?.config).toMatchObject({ status: "revoked" })
    google.isRevoked = false
    const syncs = await queuedSyncs(connectionId)

    const page = await (await callback(await start(connectionId))).text()

    expect(page).toContain(connectionId)
    const [row, ...others] = await rows()
    expect(others).toEqual([])
    expect(row?.config).toMatchObject({
      status: "installed",
      pickedFiles: [{ id: PLAN }],
    })
    expect(await queuedSyncs(connectionId)).toBe(syncs + 1)
    expect(await sourceStatus()).toBe("ok")
  })

  it("refuses a reconnect with another Google account", async () => {
    const connectionId = await connected()
    const [before] = await rows()
    google.accountId = "account-2"

    const page = await (await callback(await start(connectionId))).text()

    expect(page).toContain("This connection is for another Google account")
    expect(await rows()).toEqual([before])
  })

  it("gives the Picker token only to the person who connected", async () => {
    const connectionId = await connected()

    const res = await pickerToken(connectionId)

    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({
      accessToken: `secret-access-${google.issued}`,
      apiKey: "picker-key",
      projectNumber: "123456789012",
    })
    // Another admin connected the account.
    const [row] = await rows()
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(connections)
        .set({ config: { ...row?.config, ownerUserId: "user_other" } })
        .where(eq(connections.id, connectionId)),
    )
    expect((await pickerToken(connectionId)).status).toBe(403)
    expect((await pick(connectionId, [PLAN])).status).toBe(403)
    const files = await request(
      `/google-drive/files?connectionId=${connectionId}`,
    )
    expect(await files.json()).toEqual({ canPick: false, files: [] })
  })

  it("adds the picked files, and gives the reason for each file that it cannot read", async () => {
    const connectionId = await connected()
    google.unreadable.add(OTHER)

    const res = await pick(connectionId, [PLAN, OTHER])

    expect(await res.json()).toEqual({
      canPick: true,
      files: [{ id: PLAN, name: `File ${PLAN}` }],
      refused: [expect.stringContaining("it is deleted")],
    })
    expect((await pick(connectionId, ["../secret-path"])).status).toBe(400)
  })

  it("starts one sync after picks of a file that a source selects", async () => {
    const connectionId = await connected()
    await pick(connectionId, [PLAN])
    const sourceStatus = await addLostSource(connectionId, "gdrive-pick")

    // No source selects this file, and Google refuses the next one.
    await pick(connectionId, [OTHER])
    google.unreadable.add(PLAN)
    await pick(connectionId, [PLAN])
    expect(await sourceStatus()).toBe("out_of_access")
    expect(await queuedSyncs(connectionId)).toBe(0)

    google.unreadable.clear()
    const answers = await Promise.all([
      pick(connectionId, [PLAN]),
      pick(connectionId, [PLAN]),
      pick(connectionId, [PLAN]),
    ])
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200])
    expect(await sourceStatus()).toBe("ok")
    expect(await queuedSyncs(connectionId)).toBe(1)
  })

  it("does not take the owner from a bearer token and the admin from a cookie", async () => {
    const connectionId = await connected()
    const flow = await start()
    await getSystemDb()
      .insert(members)
      .values({
        id: `member_${Date.now()}`,
        organizationId: seed.orgId,
        userId: otherSeed.userId,
        role: "admin",
        createdAt: new Date(),
      })
    const [ownerSession] = await getSystemDb()
      .select({ token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, seed.userId))
    const mixed = {
      authorization: `Bearer ${ownerSession?.token}`,
      cookie: otherSeed.cookie,
    }
    try {
      const token = await request(
        `/google-drive/picker-token?connectionId=${connectionId}`,
        { method: "POST", headers: mixed },
      )
      expect(await token.text()).not.toContain("secret-access")
      expect(token.status).toBe(403)
      const answer = await createApp().request(
        `http://backend.test/api/v1/integrations/google-drive/callback?code=code-1&state=${flow.state}`,
        {
          headers: { ...mixed, cookie: `${otherSeed.cookie}; ${flow.cookie}` },
        },
      )
      expect(answer.status).toBe(403)
    } finally {
      await getSystemDb()
        .delete(members)
        .where(
          and(
            eq(members.organizationId, seed.orgId),
            eq(members.userId, otherSeed.userId),
          ),
        )
    }
  })

  it("gives an admin of another org 404, and changes nothing", async () => {
    const connectionId = await connected()
    const query = `?connectionId=${connectionId}`

    const answers = await Promise.all([
      request(`/google-drive/files${query}`, {}, otherSeed),
      request(`/google-drive/oauth/start${query}`, {}, otherSeed),
      pickerToken(connectionId, otherSeed),
      pick(connectionId, [PLAN], otherSeed),
      request(`/google-drive${query}`, { method: "DELETE" }, otherSeed),
    ])

    expect(answers.map((res) => res.status)).toEqual([404, 404, 404, 404, 404])
    expect(await rows()).toHaveLength(1)
  })

  it("says that the deployment has no Google app, and still removes a connection", async () => {
    const connectionId = await connected()
    const without = (path: string, init?: RequestInit) =>
      request(path, init, seed, envWithoutApp)

    expect(await (await without("/google-drive/setup")).json()).toEqual({
      isConfigured: false,
    })
    expect((await without("/google-drive/oauth/start")).status).toBe(503)
    expect(
      (
        await without(`/google-drive?connectionId=${connectionId}`, {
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
