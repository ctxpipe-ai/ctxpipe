import { createHash } from "node:crypto"

import { initLogger } from "evlog"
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
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  getIncidentIoConnectionConfig,
  markIncidentIoConnectionRevoked,
} from "../../models/incident-io-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import {
  incidentIoApiCatalogEntries,
  incidentIoApiCatalogTypes,
  incidentIoApiFollowUp,
  incidentIoApiIncident,
  incidentIoApiPostmortem,
  incidentIoApiTeams,
} from "../../test/incident-io-fixture.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { incidentIoSourceAdapter } from "./workspace-source-adapter.js"

type Row = Record<string, unknown>
const SEV1 = "incident-io/severities/01SEV1/incidents/"
const SEV2 = "incident-io/severities/01SEV2/incidents/"

const minor = (overrides: Row = {}) =>
  incidentIoApiIncident({
    id: "01INC2",
    reference: "INC-2",
    severity: { id: "01SEV2", name: "Minor", rank: 1 },
    custom_field_entries: [],
    team_ids: [],
    ...overrides,
  })

/** The incident.io organization that msw serves. */
const io = {
  severities: [] as string[],
  incidents: [] as Row[],
  followUps: [] as Row[],
  postmortems: [] as Row[],
  /** An HTTP status for a path that starts with this text. */
  status: new Map<string, number>(),
  requests: [] as string[],
  /** Runs when a post-mortem is read. */
  onContent: () => {},
  /** The status of the answer to a post-mortem read. */
  contentStatus: 200,
}

const server = setupServer(
  http.get("https://api.incident.io/*", ({ request }) => {
    const url = new URL(request.url)
    const query = url.searchParams
    const severity = query.get("severity[one_of]")
    io.requests.push(severity ? `${url.pathname}:${severity}` : url.pathname)
    for (const [prefix, status] of io.status)
      if (`${url.pathname}:${severity}`.startsWith(prefix))
        return HttpResponse.json({ type: "error" }, { status })
    const page = (rows: string, list: unknown[]) =>
      HttpResponse.json({ [rows]: list, pagination_meta: { page_size: 250 } })
    if (url.pathname.endsWith("/content")) {
      io.onContent()
      return HttpResponse.json(
        { markdown: "## Cause\n\nThe pool was too small." },
        { status: io.contentStatus },
      )
    }
    switch (url.pathname) {
      case "/v1/severities":
        return HttpResponse.json({
          severities: io.severities.map((id, rank) => ({ id, name: id, rank })),
        })
      case "/v2/incidents":
        return page(
          "incidents",
          io.incidents.filter(
            (incident) => (incident.severity as { id: string }).id === severity,
          ),
        )
      case "/v3/follow_ups":
        return page("follow_ups", io.followUps)
      case "/v1/postmortem_documents":
        return page("postmortem_documents", io.postmortems)
      case "/v3/catalog_types":
        return HttpResponse.json({ catalog_types: incidentIoApiCatalogTypes })
      case "/v3/catalog_entries":
        return page(
          "catalog_entries",
          incidentIoApiCatalogEntries[query.get("catalog_type_id") ?? ""] ?? [],
        )
      case "/v3/teams":
        return page("teams", incidentIoApiTeams)
      default:
        throw new Error(`Unexpected ${url.pathname}`)
    }
  }),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const addConnection = () =>
  seed.addConnection("incident-io", {
    organizationSlug: "acme",
    apiKeyEnc: encryptConnectionSecret("key-1", env),
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  severities: string[],
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "incident-io",
        connectionId,
        scope: { severities },
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

const blobSha = (content: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex")

/** Sync, and give what each Workspace gets. `files` are the files in git. */
async function sync(connectionId: string, files = new Map<string, string>()) {
  io.requests.length = 0
  const writes = new Map<string, WorkspaceSliceWrite>()
  const logger = createLogger({ test: "incident-io-sources" })
  await withLogger(logger, () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: incidentIoSourceAdapter,
      readExisting: async () =>
        [...files].map(([path, content]) => ({ path, sha: blobSha(content) })),
      write: async (write) => {
        writes.set(write.workspaceId, write)
      },
    }),
  )
  logger.emit()
  return writes
}

/** The files of a Workspace after a write. */
function applied(
  files: ReadonlyMap<string, string>,
  write: WorkspaceSliceWrite | undefined,
) {
  const next = new Map(files)
  for (const path of write?.deletePaths ?? []) next.delete(path)
  for (const file of write?.files ?? []) next.set(file.path, file.content)
  return next
}

const paths = (write: WorkspaceSliceWrite | undefined) =>
  (write?.files ?? []).map((file) => file.path).sort()
const contentReads = () =>
  io.requests.filter((path) => path.endsWith("/content")).length
const health = (connectionId: string) =>
  getIncidentIoConnectionConfig(seed.orgId, connectionId)
const sourceStatus = (connectionId: string) =>
  incidentIoSourceAdapter.syncStatus?.({
    orgId: seed.orgId,
    connectionId,
    scope: { severities: ["01SEV1"] },
  })

describe("incident.io source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    server.listen({ onUnhandledFrame: "error" })
    seed = await seedSourcesOrg("wsrc_incident_io")
    env = parseEnv(process.env)
  })
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-11-01T00:00:00Z"),
    })
    io.severities = ["01SEV2", "01SEV1"]
    io.incidents = [incidentIoApiIncident(), minor()]
    io.followUps = [incidentIoApiFollowUp()]
    io.postmortems = [incidentIoApiPostmortem()]
    io.status.clear()
    io.onContent = () => {}
    io.contentStatus = 200
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  afterAll(async () => {
    server.close()
    await seed.cleanup()
  })

  it("joins the lists with no request for each incident, and gives each Workspace its severities", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-one", ["01SEV1"])
    const both = await addSource(connection, "io-both", ["01SEV1", "01SEV2"])

    const writes = await sync(connection)

    expect([...io.requests].sort()).toEqual([
      "/v1/postmortem_documents",
      "/v1/postmortem_documents/01DOC1/content",
      "/v1/severities",
      // The second read checks that the incident is still public.
      "/v2/incidents:01SEV1",
      "/v2/incidents:01SEV1",
      "/v2/incidents:01SEV2",
      "/v3/catalog_entries",
      "/v3/catalog_entries",
      "/v3/catalog_types",
      "/v3/follow_ups",
      "/v3/teams",
    ])
    expect(paths(writes.get(one))).toEqual([
      `${SEV1}INC-1.md`,
      `${SEV1}INC-1.post-mortem.md`,
    ])
    expect(paths(writes.get(both))).toEqual([
      `${SEV1}INC-1.md`,
      `${SEV1}INC-1.post-mortem.md`,
      `${SEV2}INC-2.md`,
    ])
    const files = applied(new Map(), writes.get(one))
    const incident = files.get(`${SEV1}INC-1.md`) ?? ""
    expect(incident).toContain("- Checkout API\n  - Repository:")
    expect(incident).toContain("## Teams\n\n- Payments")
    expect(incident).toContain("[ENG-42](https://linear.app/acme/issue/ENG-42")
    // A customer in a custom field is not a service or a team.
    expect(incident).not.toContain("Globex")
    expect([...files.values()].join("\n")).not.toContain("@example.com")
  })

  it("gives a private incident no file, no log line, and no error", async () => {
    const logged: unknown[] = []
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        logged.push(ctx.event)
      },
    })
    const connection = await addConnection()
    const one = await addSource(connection, "io-private", ["01SEV1"])
    io.incidents.push(
      incidentIoApiIncident({
        id: "01HIDDEN",
        reference: "INC-666",
        name: "Quiet breach",
        visibility: "private",
        custom_field_entries: "not a list",
      }),
    )
    io.followUps.push(
      incidentIoApiFollowUp({ incident_id: "01HIDDEN", title: "Tell legal" }),
    )
    io.postmortems.push(
      incidentIoApiPostmortem({
        id: "01HIDDENDOC",
        incident_id: "01HIDDEN",
        title: "Quiet breach",
      }),
    )
    // The post-mortem of the public incident fails, so the sync writes a log.
    io.status.set("/v1/postmortem_documents/", 500)

    const write = (await sync(connection)).get(one)

    expect(paths(write)).toEqual([`${SEV1}INC-1.md`])
    expect(JSON.stringify(logged)).toContain("incident.io post-mortem read")
    const output = JSON.stringify([write, io.requests, logged])
    expect(output).not.toMatch(/HIDDEN|INC-666|Quiet breach|Tell legal/)
  })

  it.each([200, 403])(
    "drops an incident that becomes private during a post-mortem read that gives %i",
    async (status) => {
      const connection = await addConnection()
      const one = await addSource(connection, `io-race-${status}`, ["01SEV1"])
      const files = applied(new Map(), (await sync(connection)).get(one))
      io.incidents.push(
        incidentIoApiIncident({ id: "01INC3", reference: "INC-3" }),
      )
      io.postmortems = [
        incidentIoApiPostmortem({ updated_at: "2026-10-20T10:00:00Z" }),
      ]
      io.onContent = () => {
        io.incidents = io.incidents.map((incident) =>
          incident.id === "01INC1"
            ? { ...incident, visibility: "private" }
            : incident,
        )
        io.contentStatus = status
      }

      const write = (await sync(connection, files)).get(one)

      expect(contentReads()).toBe(1)
      expect([...applied(files, write).keys()]).toEqual([`${SEV1}INC-3.md`])
    },
  )

  it("deletes the files of an incident that became private, moved, or left", async () => {
    const connection = await addConnection()
    const both = await addSource(connection, "io-left", ["01SEV1", "01SEV2"])
    const files = applied(new Map(), (await sync(connection)).get(both))

    io.incidents = [
      incidentIoApiIncident({ visibility: "private" }),
      minor({ severity: { id: "01SEV1", name: "Critical", rank: 3 } }),
    ]
    const after = applied(files, (await sync(connection, files)).get(both))

    expect([...after.keys()]).toEqual([`${SEV1}INC-2.md`])
  })

  it("keeps the path when an incident gets a new name", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-renamed", ["01SEV2"])
    const files = applied(new Map(), (await sync(connection)).get(one))
    io.incidents = [minor({ name: "A better name" })]
    const write = (await sync(connection, files)).get(one)
    expect(paths(write)).toEqual([`${SEV2}INC-2.md`])
    expect(write?.deletePaths).toEqual([])
    expect(write?.files[0]?.content).toContain("# INC-2: A better name")
  })

  it("reads a post-mortem again only when the incident or the document changed", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-unchanged", ["01SEV1"])
    const files = applied(new Map(), (await sync(connection)).get(one))
    expect(contentReads()).toBe(1)

    expect((await sync(connection, files)).has(one)).toBe(false)
    expect(contentReads()).toBe(0)

    io.postmortems = [
      incidentIoApiPostmortem({ updated_at: "2026-10-20T10:00:00Z" }),
    ]
    expect(paths((await sync(connection, files)).get(one))).toEqual([
      `${SEV1}INC-1.md`,
    ])
    expect(contentReads()).toBe(1)
  })

  it("does not read a post-mortem again when only the joined data changed", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-joined", ["01SEV1"])
    const files = applied(new Map(), (await sync(connection)).get(one))
    io.followUps = [incidentIoApiFollowUp({ title: "Another title" })]
    expect(paths((await sync(connection, files)).get(one))).toEqual([
      `${SEV1}INC-1.md`,
    ])
    expect(contentReads()).toBe(0)
  })

  it("reads a post-mortem again when the copy in git is gone", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-copy-gone", ["01SEV1"])
    const files = applied(new Map(), (await sync(connection)).get(one))
    files.delete(`${SEV1}INC-1.post-mortem.md`)
    expect(paths((await sync(connection, files)).get(one))).toEqual([
      `${SEV1}INC-1.post-mortem.md`,
    ])
  })

  it("keeps the last post-mortem when the severity changes during a 402", async () => {
    const connection = await addConnection()
    const both = await addSource(connection, "io-moved-402", [
      "01SEV1",
      "01SEV2",
    ])
    const files = applied(new Map(), (await sync(connection)).get(both))
    io.incidents = [
      incidentIoApiIncident({
        severity: { id: "01SEV2", name: "Minor", rank: 1 },
      }),
    ]
    io.status.set("/v1/postmortem_documents/", 402)
    const during = applied(files, (await sync(connection, files)).get(both))
    expect([...during.keys()].sort()).toEqual([
      `${SEV1}INC-1.post-mortem.md`,
      `${SEV2}INC-1.md`,
    ])

    io.status.clear()
    const after = applied(during, (await sync(connection, during)).get(both))
    expect([...after.keys()].sort()).toEqual([
      `${SEV2}INC-1.md`,
      `${SEV2}INC-1.post-mortem.md`,
    ])
  })

  it.each([
    [402, "postmortem_credits", "no credits left"],
    [403, "postmortem_permission", "cannot read post-mortem content"],
  ])(
    "keeps the last post-mortem on a %i, shows it, and tries again",
    async (status, problem, detail) => {
      const connection = await addConnection()
      const one = await addSource(connection, `io-status-${status}`, ["01SEV1"])
      let files = applied(new Map(), (await sync(connection)).get(one))
      const copy = files.get(`${SEV1}INC-1.post-mortem.md`)

      io.status.set("/v1/postmortem_documents/", status)
      io.incidents = [
        incidentIoApiIncident({
          name: "New name",
          updated_at: "2026-10-20T10:00:00Z",
        }),
        incidentIoApiIncident({ id: "01INC3", reference: "INC-3" }),
      ]
      io.postmortems.push(
        incidentIoApiPostmortem({ id: "01DOC3", incident_id: "01INC3" }),
      )
      files = applied(files, (await sync(connection, files)).get(one))

      // One answer tells enough: the second document is not read.
      expect(contentReads()).toBe(1)
      expect(files.get(`${SEV1}INC-1.post-mortem.md`)).toBe(copy)
      expect(files.get(`${SEV1}INC-1.md`)).toContain("INC-1: New name")
      expect(files.get(`${SEV1}INC-1.md`)).toContain('postmortem: "waiting"')
      expect(files.has(`${SEV1}INC-3.md`)).toBe(true)
      expect(files.has(`${SEV1}INC-3.post-mortem.md`)).toBe(false)
      expect(await health(connection)).toMatchObject({
        status: "installed",
        syncProblem: problem,
      })
      expect(await sourceStatus(connection)).toEqual({
        status: "out_of_access",
        detail: expect.stringContaining(detail),
      })

      io.status.clear()
      files = applied(files, (await sync(connection, files)).get(one))
      expect(contentReads()).toBe(2)
      expect(files.get(`${SEV1}INC-1.md`)).toContain('postmortem: "copied"')
      expect(files.has(`${SEV1}INC-3.post-mortem.md`)).toBe(true)
      expect(await sourceStatus(connection)).toBeNull()
    },
  )

  it("reads at most 300 post-mortems in one sync, and the others in the next one", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-large", ["01SEV1"])
    const ids = Array.from({ length: 320 }, (_, index) => index + 1)
    io.incidents = ids.map((n) =>
      incidentIoApiIncident({ id: `01INC${n}`, reference: `INC-${n}` }),
    )
    io.postmortems = ids.map((n) =>
      incidentIoApiPostmortem({ id: `01DOC${n}`, incident_id: `01INC${n}` }),
    )
    const files = applied(new Map(), (await sync(connection)).get(one))
    expect(contentReads()).toBe(300)
    expect(files.size).toBe(620)
    const after = applied(files, (await sync(connection, files)).get(one))
    expect(contentReads()).toBe(20)
    expect(after.size).toBe(640)
  })

  it.each(["/v3/follow_ups", "/v2/incidents:01SEV1", "/v2/incidents:01SEV2"])(
    "fails the full sync and deletes nothing when %s fails",
    async (path) => {
      const connection = await addConnection()
      const slug = path.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase()
      const both = await addSource(connection, `io-outage${slug}`, [
        "01SEV1",
        "01SEV2",
      ])
      const files = applied(new Map(), (await sync(connection)).get(both))
      io.status.set(path, 500)
      // An incident that changes its severity would else lose its only copy.
      io.incidents = [
        incidentIoApiIncident({
          severity: { id: "01SEV2", name: "Minor", rank: 1 },
        }),
      ]
      await expect(sync(connection, files)).rejects.toThrow("failed (500)")
      expect((await health(connection))?.syncProblem ?? null).toBeNull()
    },
  )

  it("shows a permission that the key lost, and keeps the files", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-permission", ["01SEV1"])
    io.status.set("/v2/incidents", 403)
    expect((await sync(connection)).has(one)).toBe(false)
    expect(await health(connection)).toMatchObject({
      status: "installed",
      syncProblem: "permission",
    })
    expect(await sourceStatus(connection)).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("lost a permission"),
    })
  })

  it("writes nothing for an empty account", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-empty", ["01SEV1"])
    io.incidents = []
    expect((await sync(connection)).has(one)).toBe(false)
    expect(contentReads()).toBe(0)
    expect(await sourceStatus(connection)).toBeNull()
  })

  it("keeps the files of a severity that is gone, then marks its source", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-gone", ["01SEV9"])
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 1, cycle * 2)))
      const write = (await sync(connection)).get(one)
      expect(write).toBeUndefined()
    }
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: one,
    })
    expect(row?.status).toBe("out_of_access")
    expect(row?.statusDetail).toContain("severity 01SEV9 does not exist")
  })

  it("names a severity that does not exist when the source is checked", async () => {
    const connection = await addConnection()
    expect(
      await incidentIoSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { severities: ["01SEV1", "01SEV9"] },
        env,
      }),
    ).toBe(
      "incident.io severity 01SEV9 does not exist. Remove it from the source.",
    )
  })

  it("keeps every file and asks for a reconnect when the key is revoked", async () => {
    const connection = await addConnection()
    const one = await addSource(connection, "io-revoked", ["01SEV1"])
    io.status.set("/v2/incidents", 401)

    expect((await sync(connection)).has(one)).toBe(false)

    expect((await health(connection))?.status).toBe("revoked")
    expect(await sourceStatus(connection)).toEqual({
      status: "out_of_access",
      detail: expect.stringContaining("Reconnect incident.io"),
    })
    // The check does not store the state, so a reconnect heals the source.
    expect(
      await incidentIoSourceAdapter.checkAccess?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { severities: ["01SEV1"] },
        env,
      }),
    ).toBeNull()
    await sync(connection)
    expect(io.requests).toEqual([])
  })

  it("does not revoke a key that a reconnect replaced during the sync", async () => {
    const connection = await addConnection()
    await markIncidentIoConnectionRevoked({
      orgId: seed.orgId,
      connectionId: connection,
      apiKeyEnc: encryptConnectionSecret("key-old", env),
    })
    expect((await health(connection))?.status).toBe("installed")
  })
})
