import { createHash } from "node:crypto"

import { HttpResponse, http } from "msw"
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

import { parseEnv } from "../../config/env.js"
import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getGoogleDriveConnection,
  getGoogleDriveConnectionStatus,
} from "../../models/google-drive-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { googleDriveSourceAdapter } from "./workspace-source-adapter.js"

const PLAN = "1PlanDoc000001"
const DECK = "1DeckSlides0002"
const SHEET = "1SheetData00003"

type Answer = "ok" | "deleted" | "rateLimit"

/** The Google Drive that msw serves. */
const drive = {
  names: new Map<string, string>(),
  answers: new Map<string, Answer>(),
  /** The access token that Google accepts. */
  accessToken: "access-1",
  /** Google refuses the refresh token, as after the person took the access away. */
  refuseRefresh: false,
  refreshes: 0,
  reads: [] as string[],
  exports: [] as string[],
}

const mimeTypes: Record<string, string> = {
  [PLAN]: GOOGLE_DRIVE_MIME_TYPES.document,
  [DECK]: GOOGLE_DRIVE_MIME_TYPES.presentation,
  [SHEET]: GOOGLE_DRIVE_MIME_TYPES.spreadsheet,
}
const texts: Record<string, string> = {
  [PLAN]: "Ship it. Ask robin@example.com.",
  [DECK]: "Slide one",
  [SHEET]: "name,count\napp,2",
}

const failure = (status: number, reason: string) =>
  HttpResponse.json({ error: { errors: [{ reason }] } }, { status })

const isAllowed = (request: Request) =>
  request.headers.get("authorization") === `Bearer ${drive.accessToken}`

const server = setupServer(
  http.post("https://oauth2.googleapis.com/token", () => {
    drive.refreshes += 1
    if (drive.refuseRefresh)
      return HttpResponse.json({ error: "invalid_grant" }, { status: 400 })
    drive.accessToken = "access-2"
    return HttpResponse.json({ access_token: "access-2", expires_in: 3599 })
  }),
  http.get(
    "https://www.googleapis.com/drive/v3/files/:id",
    ({ params, request }) => {
      const id = String(params.id)
      drive.reads.push(id)
      if (!isAllowed(request)) return failure(401, "authError")
      const answer = drive.answers.get(id)
      if (answer === "deleted") return failure(404, "notFound")
      if (answer === "rateLimit") return failure(429, "rateLimitExceeded")
      return HttpResponse.json({
        id,
        name: drive.names.get(id) ?? id,
        mimeType: mimeTypes[id],
        createdTime: "2026-10-01T08:00:00.000Z",
        modifiedTime: "2026-10-14T08:00:00.000Z",
      })
    },
  ),
  http.get(
    "https://www.googleapis.com/drive/v3/files/:id/export",
    ({ params, request }) => {
      drive.exports.push(String(params.id))
      return isAllowed(request)
        ? HttpResponse.text(texts[String(params.id)])
        : failure(401, "authError")
    },
  ),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const connect = (picked = [PLAN, DECK, SHEET]) =>
  seed.addConnection("google-drive", {
    accountId: "account-1",
    accountName: "Robin Lee",
    ownerUserId: "user_fixture",
    accessTokenEnc: encryptConnectionSecret("access-1", env),
    refreshTokenEnc: encryptConnectionSecret("refresh-1", env),
    accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
    status: "installed",
    pickedFiles: picked.map((id) => ({ id, name: id })),
  })

const titles: Record<string, string> = {
  [PLAN]: "Launch plan",
  [DECK]: "Deck",
  [SHEET]: "Numbers",
}
const scopeOf = (...ids: string[]) => ({
  files: ids.map((id) => ({ id, title: titles[id] ?? id })),
})
const root = (id: string, slug: string) => `google-drive/files/${slug}--${id}/`

async function addSource(connectionId: string, slug: string, ...ids: string[]) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "google-drive",
        connectionId,
        scope: scopeOf(...ids),
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

async function sync(
  connectionId: string,
  blobs?: Array<{ path: string; sha: string }>,
) {
  const writes: WorkspaceSliceWrite[] = []
  await withLogger(createLogger({ test: "google-drive-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: googleDriveSourceAdapter,
      readExisting: blobs ? async () => blobs : undefined,
      write: async (write) => {
        writes.push(write)
      },
    }),
  )
  return new Map(writes.map((write) => [write.workspaceId, write]))
}

const paths = (write: WorkspaceSliceWrite | undefined) =>
  (write?.files ?? []).map((file) => file.path).sort()

const blobSha = (content: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex")

describe("Google Drive source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_gdrive")
    env = parseEnv({
      ...process.env,
      GOOGLE_DRIVE_CLIENT_ID: "123456789012-abc.apps.googleusercontent.com",
      GOOGLE_DRIVE_CLIENT_SECRET: "made-up-client-secret",
      GOOGLE_DRIVE_PICKER_API_KEY: "made-up-picker-key",
    })
  })
  beforeEach(() => {
    drive.names.clear()
    drive.answers.clear()
    drive.accessToken = "access-1"
    drive.refuseRefresh = false
    drive.refreshes = 0
    drive.reads.length = 0
    drive.exports.length = 0
  })
  afterEach(() => vi.useRealTimers())
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("reads each file once and writes each Workspace only its files", async () => {
    const connection = await connect()
    const plan = await addSource(connection, "gd-plan", PLAN)
    const all = await addSource(connection, "gd-all", PLAN, DECK, SHEET)

    const writes = await sync(connection)

    expect(drive.reads).toEqual([PLAN, DECK, SHEET])
    expect(paths(writes.get(plan))).toEqual([
      `${root(PLAN, "launch-plan")}index.md`,
    ])
    expect(paths(writes.get(all))).toEqual([
      `${root(DECK, "deck")}index.md`,
      `${root(PLAN, "launch-plan")}index.md`,
      `${root(SHEET, "numbers")}index.md`,
    ])
    expect(writes.get(plan)?.files[0]?.content).toContain(
      "Ship it. Ask [email removed].",
    )
  })

  it("asks Google one time for a file that two sources give another title", async () => {
    const connection = await connect()
    const first = await addSource(connection, "gd-title-1", PLAN)
    const second = await seed.addWorkspace("gd-title-2")
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: second,
      revision: "a".repeat(40),
      rows: [
        {
          sourceKey: "gd-title-2",
          provider: "google-drive",
          connectionId: connection,
          scope: { files: [{ id: PLAN, title: "Another title" }] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })

    const writes = await sync(connection)

    expect(drive.exports).toEqual([PLAN])
    expect(paths(writes.get(first))).toEqual([
      `${root(PLAN, "launch-plan")}index.md`,
    ])
    expect(paths(writes.get(second))).toEqual([
      `${root(PLAN, "another-title")}index.md`,
    ])
  })

  it("deletes the folders of a removed source, but not of a file that another source selects", async () => {
    const connection = await connect()
    const workspaceId = await addSource(connection, "gd-removed", PLAN)
    const writes: WorkspaceSliceWrite[] = []

    await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId,
      revision: "b".repeat(40),
      removed: [
        {
          provider: "google-drive",
          connectionId: connection,
          scope: scopeOf(PLAN, DECK),
        },
      ],
      adapters: { "google-drive": googleDriveSourceAdapter },
      write: async (write) => {
        writes.push(write)
      },
    })

    // The prefix also holds the `assets/` of the file.
    expect(writes).toMatchObject([
      { workspaceId, files: [], ownedPrefixes: [root(DECK, "deck")] },
    ])
  })

  it("keeps a source usable during an outage of Google and without the settings", async () => {
    const connection = await connect()
    drive.answers.set(PLAN, "rateLimit")
    vi.useFakeTimers({
      toFake: ["setTimeout"],
      shouldAdvanceTime: true,
      advanceTimeDelta: 5_000,
    })
    const check = (checkEnv: typeof env) =>
      googleDriveSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: scopeOf(PLAN, DECK),
        env: checkEnv,
      })

    expect(await check(env)).toBeNull()
    expect(await check({ ...env, GOOGLE_DRIVE_CLIENT_ID: undefined })).toEqual({
      okDetail: expect.stringContaining("removed the Google Drive settings"),
    })
  })

  it("keeps the folder of a renamed file, skips unchanged files and deletes old images", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "gd-patch", PLAN, DECK)
    const first = (await sync(connection)).get(workspace)
    const blobs = (first?.files ?? []).map((file) => ({
      path: file.path,
      sha: blobSha(file.content ?? ""),
    }))
    const oldImage = `${root(PLAN, "launch-plan")}assets/0123456789abcdef.png`

    drive.names.set(PLAN, "Launch plan 2027")
    const write = (
      await sync(connection, [
        ...blobs,
        { path: oldImage, sha: blobSha("old") },
      ])
    ).get(workspace)

    expect(paths(write)).toEqual([`${root(PLAN, "launch-plan")}index.md`])
    expect(write?.files[0]?.content).toContain("# Launch plan 2027")
    expect(write?.deletePaths).toEqual([oldImage])
  })

  it("keeps the copy of a deleted file, then marks its source", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "gd-gone", PLAN, DECK)
    drive.answers.set(PLAN, "deleted")
    vi.useFakeTimers({ toFake: ["Date"] })

    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 14, cycle * 2)))
      const write = (await sync(connection)).get(workspace)
      expect(paths(write)).toEqual([`${root(DECK, "deck")}index.md`])
      expect(write?.deletePaths ?? []).toEqual([])
    }

    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: workspace,
    })
    expect(row?.status).toBe("out_of_access")
    expect(row?.statusDetail).toContain('Google Drive file "Launch plan"')
  })

  it("does not ask Google for a file that nobody picked for this connection", async () => {
    // The same person can pick the file for another organization, and then
    // the token of this connection can read it.
    const connection = await connect([DECK])
    const workspace = await addSource(connection, "gd-other", PLAN, DECK)

    const write = (await sync(connection)).get(workspace)

    expect(drive.reads).toEqual([DECK])
    expect(paths(write)).toEqual([`${root(DECK, "deck")}index.md`])
    expect(
      await googleDriveSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: scopeOf(PLAN, DECK),
        env,
      }),
    ).toBe(
      'Google Drive file "Launch plan": nobody picked it for this connection. Pick it again, or remove it from the source.',
    )
  })

  it("refreshes a token that Google refuses, and keeps the refresh token", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "gd-refresh", PLAN, DECK)
    drive.accessToken = "none"

    expect(paths((await sync(connection)).get(workspace))).toHaveLength(2)

    expect(drive.refreshes).toBe(1)
    expect(
      await getGoogleDriveConnection(seed.orgId, connection, env),
    ).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-1" })
  })

  it("keeps every file and marks the connection when the person took the access away", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "gd-revoked", PLAN, DECK)
    drive.accessToken = "none"
    drive.refuseRefresh = true

    expect((await sync(connection)).has(workspace)).toBe(false)

    expect(await getGoogleDriveConnectionStatus(seed.orgId, connection)).toBe(
      "revoked",
    )
    expect(
      await googleDriveSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: scopeOf(PLAN),
      }),
    ).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect Google Drive"),
    })
    drive.reads.length = 0
    await sync(connection)
    expect(drive.reads).toEqual([])
  })

  it("stops at a rate limit that stays, and keeps the files that it did not read", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "gd-limit", PLAN, DECK, SHEET)
    const kept = [
      { path: `${root(DECK, "deck")}index.md`, sha: blobSha("deck") },
      { path: `${root(SHEET, "numbers")}index.md`, sha: blobSha("sheet") },
    ]
    drive.answers.set(DECK, "rateLimit")
    vi.useFakeTimers({
      toFake: ["setTimeout"],
      shouldAdvanceTime: true,
      advanceTimeDelta: 5_000,
    })

    const write = (await sync(connection, kept)).get(workspace)

    expect(paths(write)).toEqual([`${root(PLAN, "launch-plan")}index.md`])
    expect(write?.deletePaths ?? []).toEqual([])
    expect(write?.keepPrefixes).toEqual([
      root(DECK, "deck"),
      root(SHEET, "numbers"),
    ])
    expect(drive.reads).not.toContain(SHEET)
    expect(
      (
        await listWorkspaceSourceRows({
          orgId: seed.orgId,
          workspaceId: workspace,
        })
      )[0]?.status,
    ).toBe("ok")
  })
})
