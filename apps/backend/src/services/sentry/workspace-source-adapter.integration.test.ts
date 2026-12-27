import { createHash } from "node:crypto"

import { eq } from "drizzle-orm"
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

import { advanceTimersAndNetwork } from "../../../../../shared/msw-fake-timers.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { sentryConnectionConfigStoredSchema } from "../../lib/connection-config.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { sentrySourceAdapter } from "./workspace-source-adapter.js"

// The organization is in the European Union, so each read goes to its host.
const API = "https://de.sentry.io/api/0"

/** The Sentry organization that msw serves: issue numbers by project. */
const sentry = {
  issues: new Map<string, number[]>([
    ["web-app", [12, 11]],
    ["checkout", [3]],
  ]),
  eventCount: 150,
  /** A status for a project read, for example 404 or 503. */
  projectStatus: new Map<string, number>(),
  unauthorized: false,
  /** The issue list answers 429 from this page on. */
  limitedFromPage: Number.POSITIVE_INFINITY,
  reads: [] as string[],
}

/** The number of each project: the issue list takes numbers. */
const projectIds = new Map([
  ["web-app", "101"],
  ["checkout", "102"],
])

const unauthorized = () =>
  sentry.unauthorized
    ? HttpResponse.json({ detail: "Invalid token" }, { status: 401 })
    : undefined

const server = setupServer(
  http.get(`${API}/projects/acme/:slug/`, ({ params }) => {
    const slug = String(params.slug)
    sentry.reads.push(`project:${slug}`)
    const status = sentry.projectStatus.get(slug)
    return (
      unauthorized() ??
      (status
        ? HttpResponse.json({ detail: "failed" }, { status })
        : HttpResponse.json({
            id: projectIds.get(slug) ?? "199",
            slug,
            name: slug,
            teams: [],
          }))
    )
  }),
  http.get(`${API}/organizations/acme/issues/`, ({ request }) => {
    const id = new URL(request.url).searchParams.get("project")
    const slug = [...projectIds].find(([, number]) => number === id)?.[0]
    if (!slug)
      return HttpResponse.json({ detail: "Invalid project" }, { status: 400 })
    sentry.reads.push(`issues:${slug}`)
    const page = Number(new URL(request.url).searchParams.get("cursor") ?? 1)
    if (page >= sentry.limitedFromPage)
      return HttpResponse.json(
        { detail: "Too many requests for acme" },
        { status: 429 },
      )
    return (
      unauthorized() ??
      HttpResponse.json(
        (sentry.issues.get(slug) ?? []).map((number) => ({
          id: String(number),
          shortId: `${slug.toUpperCase()}-${number}`,
          title: `Error ${number}`,
          permalink: `https://acme.sentry.io/issues/${number}/`,
          level: "error",
          status: "unresolved",
          firstSeen: "2026-11-06T21:19:55Z",
          lastSeen: "2026-12-06T21:19:55Z",
          count: String(sentry.eventCount),
          metadata: { value: "do-not-mirror" },
        })),
        {
          headers: {
            // A second page exists only in the rate limit test.
            Link: `<${API}/x/>; rel="next"; results="${Number.isFinite(sentry.limitedFromPage)}"; cursor="${page + 1}"`,
          },
        },
      )
    )
  }),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const installed = () => ({
  organizationSlug: "acme",
  apiHost: "de.sentry.io",
  apiTokenEnc: encryptConnectionSecret("fixture-api-token", env),
  clientSecretEnc: encryptConnectionSecret("fixture-client-secret", env),
  status: "installed",
})

async function addSource(
  connectionId: string,
  slug: string,
  projects: string[],
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "sentry",
        connectionId,
        scope: { projects },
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
  await withLogger(createLogger({ test: "sentry-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: sentrySourceAdapter,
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

async function storedConfig(connectionId: string) {
  const [row] = await withOrgDbContext(seed.orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(eq(connections.id, connectionId)),
  )
  return sentryConnectionConfigStoredSchema.parse(row?.config)
}

describe("Sentry source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_sentry")
    env = parseEnv(process.env)
  })
  afterEach(() => {
    server.resetHandlers()
    vi.useRealTimers()
    sentry.unauthorized = false
    sentry.limitedFromPage = Number.POSITIVE_INFINITY
    sentry.reads.length = 0
    sentry.projectStatus.clear()
    sentry.eventCount = 150
  })
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("reads each project once and writes each Workspace only its projects", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-web", ["web-app"])
    const both = await addSource(connection, "sn-both", ["web-app", "checkout"])

    const writes = await sync(connection)

    expect(sentry.reads.sort()).toEqual([
      "issues:checkout",
      "issues:web-app",
      "project:checkout",
      "project:web-app",
    ])
    expect(paths(writes.get(web))).toEqual([
      "sentry/projects/web-app/issues/WEB-APP-11.md",
      "sentry/projects/web-app/issues/WEB-APP-12.md",
      "sentry/projects/web-app/project.md",
    ])
    expect(paths(writes.get(both))).toHaveLength(5)
    const text = writes
      .get(web)
      ?.files.map((file) => file.content)
      .join("\n")
    expect(text).toContain("# WEB-APP-12: Error 12")
    expect(text).not.toContain("do-not-mirror")
  })

  it("skips unchanged files and deletes the issues that left the limits", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-patch", ["web-app"])
    const first = (await sync(connection)).get(web)
    const kept = first?.files.find((file) => file.path.endsWith("-11.md"))
    const rolledOff = "sentry/projects/web-app/issues/WEB-APP-10.md"

    const write = (
      await sync(connection, [
        { path: kept?.path ?? "", sha: blobSha(kept?.content ?? "") },
        { path: rolledOff, sha: blobSha("old") },
      ])
    ).get(web)

    expect(paths(write)).toEqual([
      "sentry/projects/web-app/issues/WEB-APP-12.md",
      "sentry/projects/web-app/project.md",
    ])
    expect(write?.deletePaths).toEqual([rolledOff])
  })

  it("writes nothing when an issue only has more events of the same band", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-events", ["web-app"])
    const first = (await sync(connection)).get(web)
    sentry.eventCount = 900

    const second = await sync(
      connection,
      (first?.files ?? []).map((file) => ({
        path: file.path,
        sha: blobSha(file.content),
      })),
    )

    expect(first?.files).toHaveLength(3)
    expect(paths(second.get(web))).toEqual([])
    expect(second.get(web)?.deletePaths ?? []).toEqual([])
  })

  it("keeps a missing project, counts only permanent failures, then marks its source", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-fail-web", ["web-app"])
    const mixed = await addSource(connection, "sn-fail-mixed", [
      "gone",
      "checkout",
    ])

    // An outage keeps the copy and does not count.
    sentry.projectStatus.set("gone", 503)
    let writes = await sync(connection)
    expect(writes.get(mixed)?.keepPrefixes).toEqual(["sentry/projects/gone/"])
    expect((await storedConfig(connection)).sourceSync?.failures).toEqual({})

    sentry.projectStatus.set("gone", 404)
    vi.useFakeTimers({ toFake: ["Date"] })
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 12, cycle * 2)))
      writes = await sync(connection)
      expect(paths(writes.get(web))).toHaveLength(3)
      expect(paths(writes.get(mixed))).toEqual([
        "sentry/projects/checkout/issues/CHECKOUT-3.md",
        "sentry/projects/checkout/project.md",
      ])
    }

    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: mixed,
    })
    expect(row?.status).toBe("out_of_access")
    expect(row?.statusDetail).toContain("Sentry project gone does not exist")
    const [webRow] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: web,
    })
    expect(webRow?.status).toBe("ok")
  })

  it("deletes nothing when Sentry limits the requests in the middle of a list", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-limited", ["web-app"])
    sentry.limitedFromPage = 2
    vi.useFakeTimers({ toFake: ["setTimeout"] })

    const running = sync(connection, [
      { path: "sentry/projects/web-app/issues/WEB-APP-10.md", sha: "a" },
    ])
    let done = false
    void running.finally(() => {
      done = true
    })
    while (!done) await advanceTimersAndNetwork({ vi, server }, 1_000)
    const write = (await running).get(web)

    // The first page, then five tries of the second one.
    expect(
      sentry.reads.filter((read) => read === "issues:web-app"),
    ).toHaveLength(6)
    expect(paths(write)).toEqual([])
    expect(write?.deletePaths ?? []).toEqual([])
    expect((await storedConfig(connection)).sourceSync?.failures).toEqual({})
  })

  it.each([
    ["an outage", 503, "Sentry project failed (503)"],
    ["a malformed answer", 200, "an answer that ctxpipe cannot read"],
  ])(
    "logs no token, no project, and no text of Sentry on %s",
    async (_name, status, message) => {
      const connection = await seed.addConnection("sentry", installed())
      await addSource(connection, `sn-logs-${status}`, ["web-app"])
      server.use(
        http.get(`${API}/projects/acme/web-app/`, () =>
          HttpResponse.text("do-not-log {", { status }),
        ),
      )
      // setup-evlog turns evlog off; this test reads the drained events.
      const events: unknown[] = []
      initLogger({
        pretty: false,
        silent: true,
        drain: (ctx) => {
          events.push(ctx.event)
        },
      })
      const logger = createLogger({ test: "sentry-logs" })
      try {
        await withLogger(logger, () =>
          syncConnectionSources({
            orgId: seed.orgId,
            connectionId: connection,
            env,
            adapter: sentrySourceAdapter,
            write: async () => undefined,
          }),
        )
        logger.emit()
      } finally {
        initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
      }
      const text = JSON.stringify(events)
      expect(text).toContain(message)
      expect(text).not.toMatch(/fixture-api-token|web-app|acme|Error 3|do-not/)
    },
  )

  it("deletes the projects of a removed source that no other source selects", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const workspaceId = await addSource(connection, "sn-removed", ["checkout"])
    const writes: WorkspaceSliceWrite[] = []
    await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId,
      revision: "f".repeat(40),
      removed: [
        {
          provider: "sentry",
          connectionId: connection,
          scope: { projects: ["web-app", "checkout"] },
        },
      ],
      adapters: { sentry: sentrySourceAdapter },
      write: async (write) => {
        writes.push(write)
      },
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({
      files: [],
      ownedPrefixes: ["sentry/projects/web-app/"],
    })
  })

  it("names a missing project in the access check", async () => {
    const connection = await seed.addConnection("sentry", installed())
    sentry.projectStatus.set("gone", 404)
    sentry.projectStatus.set("private", 403)

    expect(
      await sentrySourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { projects: ["web-app", "gone", "private"] },
        env,
      }),
    ).toBe(
      "Sentry project gone does not exist, or it has a new slug. Remove it from the source, or select it again.; ctxpipe cannot read Sentry project private. Give the internal integration access to it, or remove it from the source.",
    )
  })

  it("keeps every file and marks the connection revoked when Sentry refuses its token", async () => {
    const connection = await seed.addConnection("sentry", installed())
    const web = await addSource(connection, "sn-revoked", ["web-app"])
    sentry.unauthorized = true

    const writes = await sync(connection)

    expect(writes.has(web)).toBe(false)
    expect((await storedConfig(connection)).status).toBe("revoked")
    expect(
      await sentrySourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { projects: ["web-app"] },
      }),
    ).toEqual({
      status: "out_of_access",
      detail: expect.stringMatching(/Reconnect Sentry/),
    })
    // The row stays `ok`, so a sync after the reconnect selects it.
    expect(
      await sentrySourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { projects: ["web-app"] },
        env,
      }),
    ).toBeNull()
    // A later sync does not call Sentry with the refused token.
    sentry.reads.length = 0
    await sync(connection)
    expect(sentry.reads).toEqual([])
  })
})
