import { initLogger } from "evlog"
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

import { parseEnv } from "../../config/env.js"
import { initDb } from "../../db/client.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { ClaudeSourceScope } from "../../domain/workspace-sources/providers/claude.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getClaudeConnection,
  markClaudeConnectionRevoked,
  saveClaudeConnection,
} from "../../models/claude-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { gitBlobSha } from "../connectors/assets.js"
import { claudeSourceAdapter } from "./workspace-source-adapter.js"

const BASE = "https://api.anthropic.com/v1/compliance"
const ORG = "a1b2c3d4-e5f6-4789-a012-3456789abcde"
const OTHER_ORG = "b1b2c3d4-e5f6-4789-a012-3456789abcde"
const KEY = "sk-ant-api01-fixture-secret"

type Remote = {
  id: string
  name: string
  mode?: string
  version?: string | null
  org?: string
  type?: string
  body?: string
}

/** The Claude organization that msw serves. */
const claude = {
  artifacts: [] as Remote[],
  /** Artifacts on one list page. */
  pageSize: 100,
  /** `METHOD /path` of each request. */
  requests: [] as string[],
  /** Runs before each answer: a test changes the organization, or answers. */
  before: undefined as
    | ((request: string, count: number) => Response | undefined)
    | undefined,
}

const isList = (request: string) => request === "GET /apps/code/artifacts"
const reads = () => claude.requests.filter((request) => !isList(request))

const server = setupServer(
  // Each method and each path of the host, so that the test sees all calls.
  http.all("https://api.anthropic.com/*", ({ request }) => {
    const url = new URL(request.url)
    const name = `${request.method} ${url.href.slice(BASE.length).split("?")[0]}`
    claude.requests.push(name)
    const early = claude.before?.(name, claude.requests.length)
    if (early) return early
    if (isList(name)) {
      const orgs = url.searchParams.getAll("organization_ids[]")
      const from = Number(url.searchParams.get("page") ?? 0)
      const all = claude.artifacts.filter((a) => orgs.includes(a.org ?? ORG))
      const next = from + claude.pageSize
      return HttpResponse.json({
        data: all.slice(from, next).map((a) => ({
          id: a.id,
          artifact_type: a.type ?? "code",
          name: a.name,
          organization_uuid: a.org ?? ORG,
          owner_user_id: "user_01Owner",
          published_version_id: a.version === undefined ? "1" : a.version,
          read_mode: a.mode ?? "org",
          updated_at: "2026-10-14T00:00:00Z",
          user: { id: "user_01Owner", email_address: "owner@example.com" },
          versions: [],
        })),
        has_more: next < all.length,
        next_page: next < all.length ? String(next) : null,
      })
    }
    const id = /\/artifacts\/([^/]+)\//.exec(name)?.[1]
    const found = claude.artifacts.find((a) => a.id === id)
    return found
      ? new HttpResponse(found.body ?? `Text of ${found.name}`, {
          headers: { "content-type": "text/markdown" },
        })
      : HttpResponse.json({}, { status: 404 })
  }),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const addConnection = () =>
  seed.addConnection("claude", {
    apiKeyEnc: encryptConnectionSecret(KEY, env),
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  scope: ClaudeSourceScope = { organization: ORG },
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "claude",
        connectionId,
        scope,
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

/** The log lines, as the drain of production gets them. */
const events: unknown[] = []

/** The Git tree of each Workspace, which a sync changes. */
type Trees = Map<string, Map<string, string>>

/** One sync that writes into `trees`. Gives the logged lines. */
async function sync(connectionId: string, trees: Trees) {
  const logger = createLogger({ test: "claude-sources" })
  await withLogger(logger, () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: claudeSourceAdapter,
      readExisting: async (workspaceId) =>
        [...(trees.get(workspaceId) ?? [])].map(([path, content]) => ({
          path,
          sha: gitBlobSha(Buffer.from(content)),
        })),
      write: async (write: WorkspaceSliceWrite) => {
        const tree = trees.get(write.workspaceId) ?? new Map<string, string>()
        for (const path of write.deletePaths ?? []) tree.delete(path)
        for (const file of write.files) tree.set(file.path, file.content)
        trees.set(write.workspaceId, tree)
      },
    }),
  )
  logger.emit()
  return JSON.stringify(events.splice(0))
}

const root = `claude/artifacts/${ORG}/`
const names = (trees: Trees, workspaceId: string) =>
  [...(trees.get(workspaceId)?.keys() ?? [])]
    .map((path) => path.replace(root, ""))
    .sort()

const plan = { id: "cart_01Plan", name: "Rollout plan" }
const runbook = { id: "cart_01Runbook", name: "Runbook" }
const secret = { id: "cart_01Secret", name: "Layoffs", mode: "owner" }

describe("Claude source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    initLogger({
      env: { service: "ctxpipe-backend-test" },
      pretty: false,
      silent: true,
      drain: (ctx) => void events.push(ctx.event),
    })
    seed = await seedSourcesOrg("wsrc_claude")
    env = parseEnv(process.env)
  })
  afterEach(() => {
    vi.useRealTimers()
    claude.artifacts = []
    claude.pageSize = 100
    claude.requests.length = 0
    claude.before = undefined
  })
  afterAll(async () => {
    server.close()
    initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
    await seed.cleanup()
  })

  it("writes only shared artifacts, and calls only the two artifact endpoints", async () => {
    claude.artifacts = [
      plan,
      secret,
      { ...secret, id: "cart_01Few", mode: "users" },
      runbook,
      { ...secret, id: "cart_01Web", mode: "public" },
      { id: "cart_01Doc", name: "Notes", type: "claude_docs", version: null },
      { id: "cart_01Else", name: "Other org", org: OTHER_ORG },
    ]
    claude.pageSize = 2
    const connection = await addConnection()
    const all = await addSource(connection, "cl-all")
    const one = await addSource(connection, "cl-one", {
      organization: ORG,
      artifacts: [plan.id, secret.id],
    })
    const trees: Trees = new Map()

    const logged = await sync(connection, trees)

    expect(names(trees, all)).toEqual([
      "cart_01Doc/notes.md",
      "cart_01Plan/rollout-plan.md",
      "cart_01Runbook/runbook.md",
    ])
    expect(names(trees, one)).toEqual(["cart_01Plan/rollout-plan.md"])
    const written = JSON.stringify([...trees.values()].map((tree) => [...tree]))
    expect(logged).toContain("claude-sources")
    expect(written + logged).not.toMatch(/Layoffs|owner@example\.com|user_01/)
    expect(written + logged).not.toContain(KEY)
    for (const hidden of ["cart_01Secret", "cart_01Few", "cart_01Web"])
      expect(written + logged + claude.requests.join()).not.toContain(hidden)
    // The key can read each chat of the customer. No other path is allowed.
    for (const request of claude.requests)
      expect(request).toMatch(
        /^GET \/apps\/code\/artifacts(?:\/cart_\w+\/(?:content|versions\/1))?$/,
      )
    // Two sources that name one artifact read it one time.
    expect(reads().sort()).toEqual([
      "GET /apps/code/artifacts/cart_01Doc/content",
      "GET /apps/code/artifacts/cart_01Plan/versions/1",
      "GET /apps/code/artifacts/cart_01Runbook/versions/1",
    ])
  })

  it("reads the content again only for a new version, a new name, or a new Workspace", async () => {
    claude.artifacts = [plan, runbook]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-change")
    const trees: Trees = new Map()
    await sync(connection, trees)

    claude.requests.length = 0
    await sync(connection, trees)
    expect(claude.requests).toEqual(["GET /apps/code/artifacts"])

    claude.artifacts = [
      { ...plan, version: "2", body: "New text" },
      { ...runbook, name: "On-call runbook" },
    ]
    claude.requests.length = 0
    await sync(connection, trees)
    expect(reads()).toHaveLength(2)
    expect(names(trees, all)).toEqual([
      "cart_01Plan/rollout-plan.md",
      "cart_01Runbook/on-call-runbook.md",
    ])
    expect(trees.get(all)?.get(`${root}cart_01Plan/rollout-plan.md`)).toContain(
      "New text",
    )

    const later = await addSource(connection, "cl-change-later")
    await sync(connection, trees)
    expect(names(trees, later)).toHaveLength(2)
  })

  it("removes an artifact that is deleted, private, or public now", async () => {
    const web = { id: "cart_01Web", name: "Web" }
    claude.artifacts = [plan, runbook, web, { id: "cart_01Stay", name: "Stay" }]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-gone")
    const one = await addSource(connection, "cl-gone-one", {
      organization: ORG,
      artifacts: [plan.id],
    })
    const trees: Trees = new Map()
    await sync(connection, trees)

    claude.artifacts = [
      { ...plan, mode: "owner" },
      { ...web, mode: "public" },
      { id: "cart_01Stay", name: "Stay" },
    ]
    await sync(connection, trees)

    expect(names(trees, all)).toEqual(["cart_01Stay/stay.md"])
    expect(names(trees, one)).toEqual([])
  })

  it("does not read an artifact that became private after the list", async () => {
    claude.artifacts = [plan, runbook]
    claude.before = (request, count) => {
      if (isList(request) && count === 2)
        claude.artifacts = [{ ...plan, mode: "owner" }, runbook]
      return undefined
    }
    const connection = await addConnection()
    const all = await addSource(connection, "cl-race")
    const trees: Trees = new Map()

    await sync(connection, trees)

    expect(reads()).toEqual([
      "GET /apps/code/artifacts/cart_01Runbook/versions/1",
    ])
    expect(names(trees, all)).toEqual(["cart_01Runbook/runbook.md"])
  })

  it("removes the file of an artifact that became private during the sync", async () => {
    claude.artifacts = [plan, runbook]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-race-old")
    const trees: Trees = new Map()
    await sync(connection, trees)

    claude.artifacts = [{ ...plan, version: "2" }, runbook]
    claude.requests.length = 0
    claude.before = (request, count) => {
      if (isList(request) && count === 2)
        claude.artifacts = [{ ...plan, mode: "users" }, runbook]
      return undefined
    }
    await sync(connection, trees)

    expect(reads()).toEqual([])
    expect(names(trees, all)).toEqual(["cart_01Runbook/runbook.md"])
  })

  it("removes the last artifact of an organization that the key covers", async () => {
    claude.artifacts = [plan]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-last")
    const trees: Trees = new Map()
    await sync(connection, trees)
    expect(names(trees, all)).toHaveLength(1)

    claude.artifacts = []
    await sync(connection, trees)

    expect(names(trees, all)).toEqual([])
    expect(
      (await getClaudeConnection(seed.orgId, connection, env))?.organizations,
    ).toEqual({ [ORG]: "empty" })
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: all,
    })
    expect(row?.status).toBe("ok")
  })

  it("restores a file that someone moved, and removes the moved copy", async () => {
    claude.artifacts = [plan]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-moved")
    const trees: Trees = new Map()
    await sync(connection, trees)
    const tree = trees.get(all)
    const path = `${root}cart_01Plan/rollout-plan.md`
    const text = tree?.get(path) ?? ""

    tree?.delete(path)
    tree?.set(`${root}cart_01Plan/moved.md`, text)
    await sync(connection, trees)
    expect(names(trees, all)).toEqual(["cart_01Plan/rollout-plan.md"])

    tree?.set(`${root}cart_01Plan/copy.md`, text)
    await sync(connection, trees)
    expect(names(trees, all)).toEqual(["cart_01Plan/rollout-plan.md"])
  })

  it("writes what it read in its time, and goes on in the next sync", async () => {
    claude.artifacts = Array.from({ length: 13 }, (_, index) => ({
      id: `cart_n${index}`,
      name: `N ${index}`,
    }))
    const connection = await addConnection()
    const all = await addSource(connection, "cl-slow")
    const trees: Trees = new Map()
    vi.useFakeTimers({ toFake: ["Date"] })
    claude.before = (request) => {
      if (!isList(request)) vi.setSystemTime(Date.now() + 3 * 60_000)
      return undefined
    }

    const logged = await sync(connection, trees)
    expect(names(trees, all)).toHaveLength(10)
    expect(logged).toContain('"waiting":3')

    claude.requests.length = 0
    await sync(connection, trees)
    expect(reads()).toHaveLength(3)
    expect(names(trees, all)).toHaveLength(13)
  })

  it("deletes the files of a removed source that no other source owns", async () => {
    const connection = await addConnection()
    const workspaceId = await addSource(connection, "cl-removed", {
      organization: ORG,
      artifacts: [plan.id],
    })
    const cleanup = async (scope: ClaudeSourceScope) => {
      const writes: WorkspaceSliceWrite[] = []
      await cleanupRemovedSources({
        orgId: seed.orgId,
        workspaceId,
        revision: "b".repeat(40),
        removed: [{ provider: "claude", connectionId: connection, scope }],
        adapters: { claude: claudeSourceAdapter as SourceAdapter },
        write: async (write) => void writes.push(write),
      })
      return writes.map(({ ownedPrefixes, keepPrefixes, files }) => ({
        ownedPrefixes,
        keepPrefixes,
        files,
      }))
    }
    // The full source goes away, and the list of the other source stays.
    expect(await cleanup({ organization: ORG })).toEqual([
      {
        ownedPrefixes: [root],
        keepPrefixes: [`${root}cart_01Plan/`],
        files: [],
      },
    ])
    expect(
      await cleanup({ organization: ORG, artifacts: [plan.id, runbook.id] }),
    ).toEqual([
      {
        ownedPrefixes: [`${root}cart_01Runbook/`],
        keepPrefixes: [],
        files: [],
      },
    ])
  })

  it("fails and deletes nothing when the list does not come to its end", async () => {
    claude.artifacts = [plan, runbook]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-partial")
    const trees: Trees = new Map()
    await sync(connection, trees)
    const before = names(trees, all)

    claude.pageSize = 1
    claude.requests.length = 0
    claude.before = (_request, count) =>
      count === 2
        ? HttpResponse.json(
            { error: { message: "secret detail" } },
            { status: 500, headers: { "x-should-retry": "false" } },
          )
        : undefined

    await expect(sync(connection, trees)).rejects.toThrow(
      /^Claude answers with status 500$/,
    )
    expect(names(trees, all)).toEqual(before)
  })

  it("continues after a rate limit in the middle, and keeps what it read when the limit stays", async () => {
    claude.artifacts = [plan, runbook]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-limit")
    const trees: Trees = new Map()
    const limited = (seconds: string) =>
      new HttpResponse(null, {
        status: 429,
        headers: { "retry-after": seconds },
      })
    let refused = 0
    claude.before = (request) => {
      if (!request.includes(runbook.id) || refused > 0) return undefined
      refused += 1
      return limited("0.01")
    }
    await sync(connection, trees)
    expect(refused).toBe(1)
    expect(names(trees, all)).toHaveLength(2)

    claude.artifacts = [
      { ...plan, version: "2", body: "New plan" },
      { ...runbook, version: "2", body: "New runbook" },
    ]
    claude.before = (request) =>
      request.includes(runbook.id) ? limited("3600") : undefined
    await sync(connection, trees)
    const text = () => [...(trees.get(all)?.values() ?? [])].join()
    expect(text()).toContain("New plan")
    expect(text()).toContain("Text of Runbook")

    claude.before = undefined
    claude.requests.length = 0
    await sync(connection, trees)
    expect(reads()).toEqual([
      "GET /apps/code/artifacts/cart_01Runbook/versions/2",
    ])
    expect(text()).toContain("New runbook")
  })

  it("writes the title when Claude cannot export the content", async () => {
    claude.artifacts = [plan]
    claude.before = (request) =>
      isList(request)
        ? undefined
        : HttpResponse.json({ error: {} }, { status: 422 })
    const connection = await addConnection()
    const all = await addSource(connection, "cl-422")
    const trees: Trees = new Map()
    await sync(connection, trees)
    expect([...(trees.get(all)?.values() ?? [])][0]).toMatch(
      /# Rollout plan\n[\s\S]*cannot read the content/,
    )
  })

  it("does not read the latest content of a page with no published version", async () => {
    claude.artifacts = [{ ...plan, version: null }]
    const connection = await addConnection()
    await addSource(connection, "cl-unpublished")
    await sync(connection, new Map())
    expect(reads()).toEqual([])
  })

  it("keeps every file and marks the connection revoked when Claude refuses the key", async () => {
    claude.artifacts = [plan, runbook]
    const connection = await addConnection()
    const all = await addSource(connection, "cl-revoked")
    const trees: Trees = new Map()
    await sync(connection, trees)

    claude.artifacts = [{ ...plan, version: "2" }]
    // The key stops to work after the list.
    claude.before = (request) =>
      isList(request)
        ? undefined
        : HttpResponse.json({ error: {} }, { status: 401 })
    await sync(connection, trees)

    expect(names(trees, all)).toHaveLength(2)
    expect(
      await claudeSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { organization: ORG },
      }),
    ).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect Claude"),
    })
    claude.requests.length = 0
    await sync(connection, trees)
    expect(claude.requests).toEqual([])
  })

  it.each([
    [
      "the Compliance API is off",
      "cl-off",
      async () => {
        claude.before = () => HttpResponse.json({ error: {} }, { status: 400 })
      },
      "Compliance API is on",
    ],
    [
      "a new key never gave an artifact of the organization",
      "cl-wrong-org",
      async (connectionId: string) => {
        claude.artifacts = []
        await saveClaudeConnection({
          orgId: seed.orgId,
          env,
          connectionId,
          apiKey: "sk-ant-api01-other",
          organizations: { [OTHER_ORG]: "artifacts" },
        })
      },
      "Check that the key covers it",
    ],
  ])(
    "keeps the files when %s, and tells it after some syncs",
    async (_name, slug, change, detail) => {
      claude.artifacts = [plan]
      const connection = await addConnection()
      const all = await addSource(connection, slug)
      const one = await addSource(connection, `${slug}-one`, {
        organization: ORG,
        artifacts: [plan.id],
      })
      const trees: Trees = new Map()
      await sync(connection, trees)
      await change(connection)

      vi.useFakeTimers({ toFake: ["Date"] })
      for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 9, 14, cycle * 2)))
        await sync(connection, trees)
      }

      // The full source, and the list of the same organization.
      for (const workspaceId of [all, one]) {
        expect(names(trees, workspaceId)).toEqual([
          "cart_01Plan/rollout-plan.md",
        ])
        const [row] = await listWorkspaceSourceRows({
          orgId: seed.orgId,
          workspaceId,
        })
        expect(row?.status).toBe("out_of_access")
        expect(row?.statusDetail).toContain(detail)
      }
    },
  )

  it("checks the access of a new source", async () => {
    claude.artifacts = [plan, secret]
    const connectionId = await addConnection()
    const check = (scope: ClaudeSourceScope) =>
      claudeSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId,
        scope,
        env,
      })
    expect(await check({ organization: ORG })).toBeNull()
    expect(await check({ organization: OTHER_ORG })).toContain(
      "Check that the key covers it",
    )
    expect(
      await check({ organization: ORG, artifacts: [plan.id, secret.id] }),
    ).toEqual({
      okDetail: `Not shared with the organization in Claude: ${secret.id}`,
    })
  })

  it("does not read a connection of another ctxpipe organization", async () => {
    const connectionId = await addConnection()
    const other = await seedSourcesOrg("wsrc_claude_other")
    try {
      await expect(
        claudeSourceAdapter.fetch({
          orgId: other.orgId,
          connectionId,
          scopes: [{ organization: ORG }],
          env,
          countFailures: true,
        }),
      ).rejects.toThrow("does not exist")
      expect(claude.requests).toEqual([])
    } finally {
      await other.cleanup()
      // The cleanup of the other organization closes the pool.
      initDb(process.env.DATABASE_URL ?? "")
    }
  })

  it("does not revoke a key that a reconnect replaced during the sync", async () => {
    const connectionId = await addConnection()
    await markClaudeConnectionRevoked({
      orgId: seed.orgId,
      connectionId,
      apiKeyEnc: encryptConnectionSecret("sk-ant-api01-old", env),
    })
    expect(
      (await getClaudeConnection(seed.orgId, connectionId, env))?.status,
    ).toBe("installed")
  })
})
