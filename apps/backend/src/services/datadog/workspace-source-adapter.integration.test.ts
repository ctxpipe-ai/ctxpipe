import { createHash } from "node:crypto"

import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import type { DatadogSourceScope } from "../../domain/workspace-sources/providers/datadog.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  assertCompleteSync,
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { datadogConnectionConfigStoredSchema } from "../../lib/connection-config.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { datadogSourceAdapter } from "./workspace-source-adapter.js"

const API = "https://api.datadoghq.com"

type Item = { id: number; name: string; tags: string[]; state?: string }

/** The Datadog organization that msw serves. */
const dd = {
  services: [] as Array<{ name: string; owner: string }>,
  monitors: [] as Item[],
  slos: [] as Item[],
  notebooks: new Map<string, string>(),
  /** A status for each request of a path. */
  status: new Map<string, number>(),
  tokenRefused: false,
  reads: [] as string[],
}

const refused = (path: string) => {
  dd.reads.push(path)
  const status = dd.tokenRefused ? 403 : dd.status.get(path)
  return status
    ? HttpResponse.json(
        { errors: ["vendor text"] },
        { status, headers: { "x-ratelimit-reset": "0.001" } },
      )
    : undefined
}

useMswServer(
  http.get(`${API}/api/v2/validate_keys`, () =>
    dd.tokenRefused
      ? HttpResponse.json({ errors: ["Forbidden"] }, { status: 403 })
      : HttpResponse.json({ status: "ok" }),
  ),
  http.get(`${API}/api/v2/catalog/entity`, ({ request }) => {
    const { searchParams } = new URL(request.url)
    // Like a search, this filter also gives a name that only starts so.
    const matches = (value: string, filter: string | null) =>
      filter === null || value.startsWith(filter)
    const data = dd.services
      .filter(
        ({ name, owner }) =>
          matches(name, searchParams.get("filter[name]")) &&
          matches(owner, searchParams.get("filter[owner]")),
      )
      .map(({ name, owner }) => ({
        id: name,
        attributes: { kind: "service", name, owner },
      }))
    if (Number(searchParams.get("page[offset]")) > 0)
      return HttpResponse.json({ data: [], meta: { count: data.length } })
    return (
      refused("services") ??
      HttpResponse.json({ data, meta: { count: data.length } })
    )
  }),
  http.get(`${API}/api/v1/monitor`, ({ request }) => {
    const { searchParams } = new URL(request.url)
    const tag = searchParams.get("monitor_tags") ?? ""
    const page = Number(searchParams.get("page"))
    return (
      refused(page === 0 ? "monitors" : "monitors:next") ??
      HttpResponse.json(
        page > 0
          ? []
          : dd.monitors
              .filter(({ tags }) => tags.some((item) => item.startsWith(tag)))
              .map(({ id, name, tags, state }) => ({
                id,
                name,
                tags,
                type: "query alert",
                query: "avg(last_5m):avg:errors{*} > 5",
                overall_state: state ?? "OK",
                state: { groups: {} },
                creator: { email: "person@example.com" },
              })),
      )
    )
  }),
  http.get(`${API}/api/v1/slo`, ({ request }) => {
    const { searchParams } = new URL(request.url)
    const tag = searchParams.get("tags_query") ?? ""
    if (Number(searchParams.get("offset")) > 0)
      return HttpResponse.json({ data: [] })
    const data = dd.slos
      .filter(({ tags }) => tags.some((item) => item.startsWith(tag)))
      .map(({ id, name, tags }) => ({
        id: `slo-${id}`,
        name,
        tags,
        type: "monitor",
        thresholds: [{ timeframe: "7d", target: 99 }],
      }))
    return (
      refused("slos") ??
      HttpResponse.json({
        data,
        metadata: { page: { total_filtered_count: data.length } },
      })
    )
  }),
  http.get(`${API}/api/v1/notebooks/:id`, ({ params }) => {
    const text = dd.notebooks.get(String(params.id))
    return (
      refused(`notebook:${String(params.id)}`) ??
      (text === undefined
        ? HttpResponse.json({ errors: ["Not found"] }, { status: 404 })
        : HttpResponse.json({
            data: {
              id: Number(params.id),
              type: "notebooks",
              attributes: {
                name: "Runbook",
                cells: [
                  { attributes: { definition: { type: "markdown", text } } },
                ],
              },
            },
          }))
    )
  }),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const connect = () =>
  seed.addConnection("datadog", {
    site: "datadoghq.com",
    datadogOrgId: "org-1",
    datadogOrgName: "Acme",
    accessTokenEnc: encryptConnectionSecret("ddsat_fixture", env),
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  scope: DatadogSourceScope,
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "datadog",
        connectionId,
        scope,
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

/** The result of the last sync. */
let lastSync: Awaited<ReturnType<typeof syncConnectionSources>>

/** One sync. `before` is the write of an earlier sync, now in the repository. */
async function sync(
  connectionId: string,
  before?: WorkspaceSliceWrite,
): Promise<Map<string, WorkspaceSliceWrite>> {
  const writes: WorkspaceSliceWrite[] = []
  lastSync = await withLogger(createLogger({ test: "datadog-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: datadogSourceAdapter,
      readExisting: before
        ? async () =>
            before.files.map(({ path, content }) => ({
              path,
              sha: blobSha(String(content)),
            }))
        : undefined,
      write: async (write) => {
        writes.push(write)
      },
    }),
  )
  return new Map(writes.map((write) => [write.workspaceId, write]))
}

const paths = (write: WorkspaceSliceWrite | undefined) =>
  (write?.files ?? []).map((file) => file.path).sort()

async function storedConfig(connectionId: string) {
  const [row] = await withOrgDbContext(seed.orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(eq(connections.id, connectionId)),
  )
  return datadogConnectionConfigStoredSchema.parse(row?.config)
}

const checkAccess = (connectionId: string, scope: DatadogSourceScope) =>
  datadogSourceAdapter.checkAccess?.({
    orgId: seed.orgId,
    connectionId,
    scope,
    env,
  })

describe("Datadog source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    seed = await seedSourcesOrg("wsrc_datadog")
    env = parseEnv(process.env)
  })
  beforeEach(() => {
    vi.useRealTimers()
    dd.services = [
      { name: "checkout", owner: "payments" },
      { name: "checkout-v2", owner: "payments-eu" },
    ]
    dd.monitors = [
      { id: 1, name: "Errors", tags: ["team:payments", "service:checkout"] },
      { id: 2, name: "Latency", tags: ["team:payments"] },
      { id: 3, name: "Other team", tags: ["team:payments-eu"] },
    ]
    dd.slos = [{ id: 1, name: "Availability", tags: ["team:payments"] }]
    dd.notebooks = new Map([["42", "Restart the worker."]])
    dd.status.clear()
    dd.tokenRefused = false
    dd.reads.length = 0
  })
  afterAll(async () => {
    vi.useRealTimers()
    await seed.cleanup()
  })

  it("reads each item once and gives each Workspace only what it selected", async () => {
    const connection = await connect()
    const team = await addSource(connection, "dd-team", { teams: ["payments"] })
    const service = await addSource(connection, "dd-service", {
      teams: ["payments"],
      services: ["checkout"],
      notebooks: [42],
    })

    const writes = await sync(connection)

    expect(dd.reads.filter((read) => read !== "monitors:next")).toEqual([
      ...["services", "monitors", "slos"],
      ...["services", "monitors", "slos"],
      "notebook:42",
    ])
    // The filter of msw also gives the items of `payments-eu`.
    expect(paths(writes.get(team))).toEqual([
      "datadog/teams/payments/monitors/1.md",
      "datadog/teams/payments/monitors/2.md",
      "datadog/teams/payments/services/checkout.md",
      "datadog/teams/payments/slos/slo-1.md",
      "datadog/teams/payments/team.md",
    ])
    expect(
      paths(writes.get(service)).filter((path) => !path.includes("/teams/")),
    ).toEqual([
      "datadog/notebooks/42/notebook.md",
      "datadog/services/checkout/monitors/1.md",
      "datadog/services/checkout/service.md",
    ])
  })

  it("writes nothing when only the state of a monitor changed, and follows a rename and a delete", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "dd-patch", {
      teams: ["payments"],
    })
    const first = (await sync(connection)).get(workspace)
    expect(assertCompleteSync(lastSync)).toBe(lastSync)

    dd.monitors = dd.monitors.map((item) => ({ ...item, state: "Alert" }))
    const same = (await sync(connection, first)).get(workspace)
    expect(same?.files ?? []).toEqual([])
    expect(same?.deletePaths ?? []).toEqual([])

    dd.monitors = [{ id: 1, name: "Checkout errors", tags: ["team:payments"] }]
    const changed = (await sync(connection, first)).get(workspace)
    expect(paths(changed)).toEqual(["datadog/teams/payments/monitors/1.md"])
    expect(changed?.deletePaths).toEqual([
      "datadog/teams/payments/monitors/2.md",
    ])
  })

  it("deletes no file when one list of the item cannot be read to its end", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "dd-partial", {
      teams: ["payments"],
      notebooks: [42],
    })
    const first = (await sync(connection)).get(workspace)
    dd.monitors = []
    for (const [path, status] of [
      ["monitors", 500],
      ["slos", 503],
      ["services", 502],
    ] as const) {
      dd.status.clear()
      dd.status.set(path, status)
      const write = (await sync(connection, first)).get(workspace)
      expect(write?.deletePaths ?? []).toEqual([])
      expect(write?.keepPrefixes ?? ["datadog/teams/payments/"]).toContain(
        "datadog/teams/payments/",
      )
      expect(lastSync.failed).toEqual(["team:payments"])
      expect(() => assertCompleteSync(lastSync)).toThrow(
        "The sync could not read team:payments",
      )
    }
    expect((await storedConfig(connection)).sourceSync?.failures).toEqual({})
  })

  it("keeps the files when a rate limit does not end, and does not ask for the next items", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "dd-limit", {
      teams: ["payments", "ops"],
      notebooks: [42],
    })
    const first = (await sync(connection)).get(workspace)
    dd.reads.length = 0
    dd.status.set("monitors", 429)

    const write = (await sync(connection, first)).get(workspace)

    expect(dd.reads).toEqual(["services", ...Array(5).fill("monitors")])
    expect(write?.files ?? []).toEqual([])
    expect(write?.deletePaths ?? []).toEqual([])
    expect(lastSync.failed).toEqual(["team:payments"])
    expect((await storedConfig(connection)).status).toBe("installed")
  })

  it("syncs an empty account with no error", async () => {
    dd.services = []
    dd.monitors = []
    dd.slos = []
    const connection = await connect()
    const workspace = await addSource(connection, "dd-empty", {
      teams: ["payments"],
      services: ["checkout"],
    })
    const write = (await sync(connection)).get(workspace)
    expect(paths(write)).toEqual([
      "datadog/services/checkout/service.md",
      "datadog/teams/payments/team.md",
    ])
  })

  it("marks the source after three syncs when a notebook is gone or a scope is missing", async () => {
    const connection = await connect()
    const gone = await addSource(connection, "dd-gone", { notebooks: [7] })
    const scope = await addSource(connection, "dd-scope", {
      services: ["checkout"],
    })
    const fine = await addSource(connection, "dd-fine", { notebooks: [42] })
    dd.status.set("monitors", 403)

    vi.useFakeTimers({ toFake: ["Date"] })
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 27, cycle * 2)))
      await sync(connection)
    }

    const rowOf = async (workspaceId: string) =>
      (await listWorkspaceSourceRows({ orgId: seed.orgId, workspaceId }))[0]
    expect(await rowOf(gone)).toMatchObject({
      status: "out_of_access",
      statusDetail: expect.stringContaining("notebook 7 does not exist"),
    })
    expect(await rowOf(scope)).toMatchObject({
      status: "out_of_access",
      statusDetail: expect.stringContaining("the scope monitors_read"),
    })
    expect((await rowOf(fine))?.status).toBe("ok")
    expect((await storedConfig(connection)).status).toBe("installed")
  })

  it("marks the connection revoked when Datadog refuses its token, and keeps every file", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "dd-revoked", {
      teams: ["payments"],
      notebooks: [42],
    })
    const first = (await sync(connection)).get(workspace)
    dd.tokenRefused = true

    const write = (await sync(connection, first)).get(workspace)

    expect(write?.deletePaths ?? []).toEqual([])
    expect((await storedConfig(connection)).status).toBe("revoked")
    expect(
      await datadogSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { teams: ["payments"] },
      }),
    ).toEqual({
      status: "out_of_access",
      detail: expect.stringMatching(/Reconnect Datadog/),
    })
    // A later sync does not call Datadog with the refused token.
    dd.reads.length = 0
    await sync(connection)
    expect(dd.reads).toEqual([])
  })

  it("names a missing notebook in the access check, and accepts an empty team", async () => {
    const connection = await connect()
    expect(await checkAccess(connection, { teams: ["nobody"] })).toBeNull()
    expect(await checkAccess(connection, { notebooks: [42, 7] })).toBe(
      "Datadog notebook 7 does not exist. Remove it from the source.",
    )
    dd.tokenRefused = true
    expect(await checkAccess(connection, { teams: ["payments"] })).toMatch(
      /Reconnect Datadog/,
    )
    expect((await storedConfig(connection)).status).toBe("revoked")
  })

  it("removes the folders of a removed source, and keeps those that another source still selects", async () => {
    const connection = await connect()
    const workspaceId = await addSource(connection, "dd-removed", {
      teams: ["payments"],
    })
    const writes: WorkspaceSliceWrite[] = []
    await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId,
      revision: "b".repeat(40),
      removed: [
        {
          provider: "datadog",
          connectionId: connection,
          scope: { teams: ["payments", "ops"], notebooks: [42] },
        },
      ],
      adapters: { datadog: datadogSourceAdapter },
      write: async (write) => {
        writes.push(write)
      },
    })
    expect(writes).toMatchObject([
      {
        files: [],
        ownedPrefixes: ["datadog/notebooks/42/", "datadog/teams/ops/"],
        keepPrefixes: [],
      },
    ])
  })

  it("does not give a connection to another organization", async () => {
    const connection = await connect()
    await expect(
      datadogSourceAdapter.fetch({
        orgId: "org_other",
        connectionId: connection,
        scopes: [{ teams: ["payments"] }],
        env,
        countFailures: true,
      }),
    ).rejects.toThrow("The Datadog connection does not exist")
    expect(dd.reads).toEqual([])
  })
})
