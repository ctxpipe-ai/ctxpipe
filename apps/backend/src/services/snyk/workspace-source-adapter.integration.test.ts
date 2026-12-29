import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"

import { eq } from "drizzle-orm"
import { initLogger } from "evlog"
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

import { madeUpPrivateKey } from "../../../test/made-up-key.js"
import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import type { SnykSourceScope } from "../../domain/workspace-sources/providers/snyk.js"
import {
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { snykConnectionConfigStoredSchema } from "../../lib/connection-config.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { snykSourceAdapter } from "./workspace-source-adapter.js"

const API = "https://api.snyk.io"
const ORG = "0a000000-0000-4000-8000-00000000000a"
const WEB = "0b000000-0000-4000-8000-000000000001"
const API_PROJECT = "0b000000-0000-4000-8000-000000000002"
const root = (id: string) => `snyk/projects/${ORG}/${id}/`

type Issue = {
  key: string
  title: string
  /** Without it, the answer has a wrong shape. */
  ignored?: boolean
  type?: string
  assetKey?: string
  /** The package and its version. */
  dependency?: [string, string]
}

/** The Snyk organization that msw serves. */
const snyk = {
  projects: new Map<string, string>(),
  issues: new Map<string, Issue[]>(),
  /** The v1 ignores of each project, by issue id. */
  ignores: new Map<string, Record<string, unknown>>(),
  policies: [] as unknown[],
  /** A status for each request of a read. */
  status: new Map<string, number>(),
  tokenRefused: false,
  /** An organization with no project. */
  otherOrganization: "",
  reads: [] as string[],
}

/** The read is in the log. The refusal text of Snyk names an open issue. */
const refused = (read: string) => {
  snyk.reads.push(read)
  const status = snyk.tokenRefused ? 401 : snyk.status.get(read)
  return status
    ? HttpResponse.json(
        { errors: [{ detail: "Remote Code Execution SNYK-JS-OPEN-1" }] },
        { status, headers: { "retry-after": "0.001" } },
      )
    : undefined
}

useMswServer(
  http.get(`${API}/rest/orgs`, () =>
    snyk.tokenRefused
      ? HttpResponse.json({}, { status: 401 })
      : HttpResponse.json({ data: [] }),
  ),
  http.get(
    `${API}/rest/orgs/${ORG}`,
    () =>
      refused("organization") ??
      HttpResponse.json({
        data: {
          id: ORG,
          type: "org",
          attributes: { name: "Acme", slug: "acme" },
        },
      }),
  ),
  http.get(`${API}/rest/orgs/:id/projects`, ({ request, params }) => {
    if (params.id === snyk.otherOrganization)
      return HttpResponse.json({ data: [] })
    const ids = new URL(request.url).searchParams.get("ids")?.split(",") ?? []
    return (
      refused("projects") ??
      HttpResponse.json({
        data: ids.flatMap((id) => {
          const name = snyk.projects.get(id)
          return name
            ? [
                {
                  id,
                  type: "project",
                  attributes: { name, type: "npm", status: "active" },
                  meta: {
                    latest_issue_counts: {
                      critical: 1,
                      high: 0,
                      medium: 0,
                      low: 0,
                    },
                  },
                },
              ]
            : []
        }),
      })
    )
  }),
  // Snyk applies no filter here, so the answer also has the open issues.
  http.get(`${API}/rest/orgs/${ORG}/issues`, ({ request }) => {
    const { searchParams } = new URL(request.url)
    const id = searchParams.get("scan_item.id") ?? ""
    const second = searchParams.has("starting_after")
    const all = snyk.issues.get(id) ?? []
    return (
      refused(`issues:${id}${second ? ":2" : ""}`) ??
      HttpResponse.json({
        data: (second ? all.slice(1) : all.slice(0, 1)).map((issue) => ({
          id: "0c000000-0000-4000-8000-000000000001",
          type: "issue",
          attributes: {
            key: issue.key,
            key_asset: issue.assetKey,
            title: issue.title,
            type: issue.type ?? "package_vulnerability",
            status: "open",
            ignored: issue.ignored,
            effective_severity_level: "critical",
            coordinates: issue.dependency && [
              {
                representations: [
                  {
                    dependency: {
                      package_name: issue.dependency[0],
                      package_version: issue.dependency[1],
                    },
                  },
                ],
              },
            ],
            description: `Details of ${issue.title}`,
          },
          relationships: {
            scan_item: { data: { id, type: "project" } },
          },
        })),
        links:
          second || all.length < 2
            ? {}
            : { next: "/orgs/x/issues?starting_after=second" },
      })
    )
  }),
  http.get(
    `${API}/v1/org/${ORG}/project/:id/ignores`,
    ({ params }) =>
      refused(`ignores:${String(params.id)}`) ??
      HttpResponse.json(snyk.ignores.get(String(params.id)) ?? {}),
  ),
  http.get(
    `${API}/rest/orgs/${ORG}/policies`,
    () => refused("policies") ?? HttpResponse.json({ data: snyk.policies }),
  ),
)

const ignore = (reason: string, expires?: string) => [
  {
    "*": {
      reason,
      reasonType: expires ? "temporary-ignore" : "wont-fix",
      created: "2026-01-01T00:00:00.000Z",
      ignoredBy: { id: "u-1", name: "Ada", email: "ada@example.com" },
      disregardIfFixable: false,
      ...(expires ? { expires } : {}),
    },
  },
]

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const connect = () =>
  seed.addConnection("snyk", {
    region: "SNYK-US-01",
    accountName: "Acme",
    apiTokenEnc: encryptConnectionSecret("snyk-token-fixture", env),
    status: "installed",
  })

const scopeOf = (...ids: string[]): SnykSourceScope => ({
  projects: ids.map((id) => ({
    id,
    organization: ORG,
    name: id === WEB ? "web" : "api",
  })),
})

async function addSource(
  connectionId: string,
  slug: string,
  scope: SnykSourceScope,
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "snyk",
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

/** One sync. `before` is the write of an earlier sync, now in the repository. */
async function sync(
  connectionId: string,
  before?: WorkspaceSliceWrite,
  options: { manual?: boolean } = {},
): Promise<Map<string, WorkspaceSliceWrite>> {
  const writes: WorkspaceSliceWrite[] = []
  await withLogger(createLogger({ test: "snyk-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: snykSourceAdapter,
      ...options,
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

const contentOf = (write: WorkspaceSliceWrite | undefined, id = WEB) =>
  String(
    write?.files.find(({ path }) => path === `${root(id)}project.md`)
      ?.content ?? "",
  )

async function storedConfig(connectionId: string) {
  const [row] = await withOrgDbContext(seed.orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(eq(connections.id, connectionId)),
  )
  return snykConnectionConfigStoredSchema.parse(row?.config)
}

const statusOf = (connectionId: string, scope: SnykSourceScope) =>
  snykSourceAdapter.syncStatus?.({ orgId: seed.orgId, connectionId, scope })

describe("Snyk source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    seed = await seedSourcesOrg("wsrc_snyk")
    env = parseEnv(process.env)
  })
  beforeEach(() => {
    vi.useRealTimers()
    snyk.projects = new Map([
      [WEB, "acme/web:package.json"],
      [API_PROJECT, "acme/api:pom.xml"],
    ])
    snyk.issues = new Map([
      [
        WEB,
        [
          { key: "SNYK-JS-ACCEPTED-1", title: "Accepted XSS", ignored: true },
          {
            key: "SNYK-JS-OPEN-1",
            title: "Remote Code Execution",
            ignored: false,
          },
        ],
      ],
    ])
    snyk.ignores = new Map([
      [WEB, { "SNYK-JS-ACCEPTED-1": ignore("Only used in tests.") }],
    ])
    snyk.policies = []
    snyk.status.clear()
    snyk.tokenRefused = false
    snyk.reads.length = 0
  })
  afterAll(async () => {
    vi.useRealTimers()
    await seed.cleanup()
  })

  it("reads each project one time, and asks for the ignores only where Snyk ignores an issue", async () => {
    const connection = await connect()
    const web = await addSource(connection, "snyk-web", scopeOf(WEB))
    const both = await addSource(
      connection,
      "snyk-both",
      scopeOf(WEB, API_PROJECT),
    )

    const writes = await sync(connection)

    expect(snyk.reads).toEqual([
      "projects",
      "organization",
      `issues:${WEB}`,
      `issues:${WEB}:2`,
      `ignores:${WEB}`,
      `issues:${API_PROJECT}`,
    ])
    expect(writes.get(web)?.files.map(({ path }) => path)).toEqual([
      `${root(WEB)}project.md`,
    ])
    expect(writes.get(both)?.files.map(({ path }) => path)).toEqual([
      `${root(WEB)}project.md`,
      `${root(API_PROJECT)}project.md`,
    ])
    expect(contentOf(writes.get(web))).toContain("> Only used in tests.")
    expect(contentOf(writes.get(both), API_PROJECT)).toContain(
      "No risk is accepted.",
    )
  })

  it("leaves no title and no id of an open issue in a file, a log, an error, or the stored state", async () => {
    const logged: unknown[] = []
    initLogger({
      silent: true,
      drain: ({ event }) => {
        logged.push(event)
      },
    })
    const connection = await connect()
    const scope = scopeOf(WEB, API_PROJECT)
    const workspace = await addSource(connection, "snyk-open", scope)
    const seen: unknown[] = []
    try {
      // A full sync, then each read refused, and each read down.
      seen.push(...(await sync(connection)).values())
      for (const status of [403, 500])
        for (const read of [
          "projects",
          "organization",
          `issues:${WEB}`,
          `issues:${WEB}:2`,
          `ignores:${WEB}`,
        ]) {
          snyk.status = new Map([[read, status]])
          seen.push(...(await sync(connection)).values())
          seen.push(await statusOf(connection, scope))
        }
      // Then an answer that ctxpipe cannot parse, with the open issue in it.
      snyk.status.clear()
      snyk.issues.set(WEB, [
        { key: "SNYK-JS-OPEN-1", title: "Remote Code Execution" },
      ])
      seen.push(...(await sync(connection)).values())
      seen.push(await storedConfig(connection))
    } finally {
      initLogger({ enabled: false })
    }

    expect(contentOf(seen[0] as WorkspaceSliceWrite)).toContain("Accepted XSS")
    expect((seen[0] as WorkspaceSliceWrite).workspaceId).toBe(workspace)
    const everything = JSON.stringify([seen, logged])
    expect(everything).not.toMatch(/SNYK-JS-OPEN-1|Remote Code Execution/)
    // The errors are in the log, so the check above did read them.
    expect(everything).toContain("The Snyk read of the ignores failed (500)")
    expect(everything).toContain(
      "The Snyk answer for the ignored issues has a wrong shape",
    )
    expect(everything).not.toMatch(/ada@example\.com|snyk-token-fixture/)
  })

  it("writes no secret of a reason or a name, also one that is alone or over more lines", async () => {
    // Made at run time, so that no scanner finds a secret in this file.
    const gitlab = `glpat-${randomBytes(10).toString("hex")}`
    const key = madeUpPrivateKey(2048)
    snyk.projects.set(WEB, `acme/web ${gitlab}`)
    snyk.ignores.set(WEB, {
      "SNYK-JS-ACCEPTED-1": ignore(
        `Checked with ${gitlab} by hand.\n${key}\nOnly in tests.`,
      ),
    })
    const connection = await connect()
    const workspace = await addSource(connection, "snyk-secret", scopeOf(WEB))

    const content = contentOf((await sync(connection)).get(workspace))

    expect(content).toContain("Checked with")
    expect(content).toContain("Only in tests.")
    expect(content).toContain("REDACTED")
    for (const secret of [gitlab, ...key.split("\n")])
      expect(content).not.toContain(secret)
  })

  it("keeps the last copy and says so when the secret scrubber fails, and reads the project again later", async () => {
    const connection = await connect()
    const scope = scopeOf(WEB)
    const workspace = await addSource(connection, "snyk-scrubber", scope)
    const first = (await sync(connection)).get(workspace)
    snyk.ignores.set(WEB, { "SNYK-JS-ACCEPTED-1": ignore("A new reason.") })
    // Stop the scrubber of this test file. A new one cannot start.
    vi.stubEnv("CTXPIPE_CONVERT", "/nonexistent/ctxpipe-convert")
    const pid = execFileSync("pgrep", [
      "-P",
      String(process.pid),
      "-f",
      "--",
      "--scrub",
    ])
    process.kill(Number(pid.toString().trim()), "SIGKILL")
    try {
      const write = (await sync(connection, first)).get(workspace)
      expect(write?.files ?? []).toEqual([])
      expect(write?.deletePaths ?? []).toEqual([])
      expect(await statusOf(connection, scope)).toEqual({
        status: "out_of_access",
        detail:
          "web: The sync of this project failed. ctxpipe keeps the last copy and tries again at the next sync.",
      })
    } finally {
      vi.unstubAllEnvs()
    }

    const later = (await sync(connection, first)).get(workspace)
    expect(contentOf(later)).toContain("> A new reason.")
    expect(await statusOf(connection, scope)).toBeNull()
  })

  it("removes an acceptance on the day it ends, with no change at Snyk", async () => {
    snyk.ignores.set(WEB, {
      "SNYK-JS-ACCEPTED-1": ignore("Until the upgrade.", "2027-01-31"),
    })
    const connection = await connect()
    const workspace = await addSource(connection, "snyk-end", scopeOf(WEB))
    vi.useFakeTimers({ toFake: ["Date"] })

    vi.setSystemTime(new Date("2027-01-30T22:00:00Z"))
    const first = (await sync(connection)).get(workspace)
    expect(contentOf(first)).toContain("- Ends at: 2027-01-31T00:00:00Z.")
    expect(contentOf(first)).toContain('expires_at: "2027-01-31T00:00:00Z"')

    vi.setSystemTime(new Date("2027-01-31T00:00:01Z"))
    const last = (await sync(connection, first)).get(workspace)
    expect(last?.files).toHaveLength(1)
    expect(contentOf(last)).not.toMatch(/Accepted XSS|SNYK-JS-ACCEPTED-1/)
    expect(contentOf(last)).toContain("No risk is accepted.")
  })

  describe("an ignore for each path and for one path", () => {
    const ID = "SNYK-JS-LODASH-1"
    const lodash = (version: string): Issue => ({
      key: `${ID}:lodash:${version}`,
      title: `Lodash ${version}`,
      ignored: true,
      dependency: ["lodash", version],
    })
    const forPath = (path: string, reason: string) => ({
      [path]: {
        reason,
        reasonType: "wont-fix",
        created: "2026-01-01T00:00:00.000Z",
        ignoredBy: { name: "Ada" },
      },
    })
    const viaApp = "web@1.0.0 > app@2.0.0 > lodash@4.17.15"
    const viaCli = "web@1.0.0 > cli@3.0.0 > lodash@4.17.15"
    const viaOld = "web@1.0.0 > old@1.0.0 > lodash@3.10.1"

    /** The section of each accepted issue, by its title, and the rest. */
    async function sections(slug: string, issues: Issue[], ignores: unknown) {
      snyk.issues = new Map([[WEB, issues]])
      snyk.ignores = new Map([[WEB, { [ID]: ignores }]])
      const connection = await connect()
      const workspace = await addSource(connection, slug, scopeOf(WEB))
      const content = contentOf((await sync(connection)).get(workspace))
      // The names of the packages on a path are a dependency tree.
      expect(content).not.toMatch(/app@2|cli@3|old@1/)
      return {
        content,
        accepted: Object.fromEntries(
          content
            .split(/^### /m)
            .slice(1)
            .map((section) => [
              section.split("\n")[0],
              {
                reasons: [...section.matchAll(/^> (.+)$/gm)].map(
                  ([, reason]) => reason,
                ),
                somePaths: section.includes("some dependency paths"),
              },
            ]),
        ),
      }
    }

    it("accepts each version when the ignore is for all paths", async () => {
      const { accepted, content } = await sections(
        "snyk-all-paths",
        [lodash("4.17.15"), lodash("3.10.1")],
        [forPath("*", "Not reachable.")],
      )
      expect(accepted).toEqual({
        "Lodash 4.17.15": { reasons: ["Not reachable."], somePaths: false },
        "Lodash 3.10.1": { reasons: ["Not reachable."], somePaths: false },
      })
      expect(content).not.toContain("Snyk ignores")
    })

    it("accepts the one version of a package when the ignore is for one path", async () => {
      const { accepted, content } = await sections(
        "snyk-one-path",
        [lodash("4.17.15")],
        [forPath(viaApp, "Only in the app.")],
      )
      expect(accepted).toEqual({
        "Lodash 4.17.15": { reasons: ["Only in the app."], somePaths: true },
      })
      expect(content).not.toContain("Snyk ignores")
    })

    // Snyk documents a list of objects with a path as the key, so two paths
    // can be in two objects or in one.
    it.each([
      ["two objects", (one: object, two: object): unknown[] => [one, two]],
      ["one object", (one: object, two: object) => [{ ...one, ...two }]],
    ])(
      "gives both reasons of two paths to one version, from %s",
      async (name, shape) => {
        const { accepted } = await sections(
          `snyk-two-${name.replace(" ", "-")}`,
          [lodash("4.17.15")],
          shape(forPath(viaApp, "App."), forPath(viaCli, "Command line.")),
        )
        expect(accepted).toEqual({
          "Lodash 4.17.15": {
            reasons: ["App.", "Command line."],
            somePaths: true,
          },
        })
      },
    )

    it("gives each version only the reason of its own path", async () => {
      const { accepted } = await sections(
        "snyk-two-versions",
        [lodash("4.17.15"), lodash("3.10.1")],
        [forPath(viaApp, "New one."), forPath(viaOld, "Old one.")],
      )
      expect(accepted).toEqual({
        "Lodash 4.17.15": { reasons: ["New one."], somePaths: true },
        "Lodash 3.10.1": { reasons: ["Old one."], somePaths: true },
      })
    })

    it("only counts the version that no path names", async () => {
      const { accepted, content } = await sections(
        "snyk-other-version",
        [lodash("4.17.15"), lodash("3.10.1")],
        [forPath(viaApp, "New one.")],
      )
      expect(Object.keys(accepted)).toEqual(["Lodash 4.17.15"])
      expect(content).not.toContain("3.10.1")
      expect(content).toContain("Snyk ignores 1 more issue,")
    })
  })

  it("writes nothing when nothing changed, and follows a rename at the same path", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "snyk-same", scopeOf(WEB))
    const first = (await sync(connection)).get(workspace)

    expect((await sync(connection, first)).get(workspace)?.files ?? []).toEqual(
      [],
    )

    snyk.projects.set(WEB, "acme/shop:package.json")
    const renamed = (await sync(connection, first)).get(workspace)
    expect(renamed?.files.map(({ path }) => path)).toEqual([
      `${root(WEB)}project.md`,
    ])
    expect(contentOf(renamed)).toContain("# acme/shop:package.json")
  })

  it("asks for the policies one time, only for a Snyk Code issue that has no ignore of the project", async () => {
    const code = (assetKey: string): Issue => ({
      key: `${assetKey}:aa.bb:1`,
      title: `Finding ${assetKey}`,
      ignored: true,
      type: "code",
      assetKey,
    })
    snyk.issues = new Map([
      [WEB, [code("asset-1"), code("asset-2")]],
      [API_PROJECT, [code("asset-1")]],
    ])
    snyk.ignores = new Map()
    snyk.policies = [
      {
        attributes: {
          action_type: "ignore",
          action: {
            data: { ignore_type: "not-vulnerable", reason: "Test code." },
          },
          conditions_group: {
            conditions: [
              {
                field: "snyk/asset/finding/v1",
                operator: "includes",
                value: "asset-1",
              },
            ],
          },
          created_at: "2026-01-01T00:00:00Z",
          created_by: { name: "Ada", email: "ada@example.com" },
          review: "approved",
        },
      },
    ]
    const connection = await connect()
    const workspace = await addSource(
      connection,
      "snyk-policy",
      scopeOf(WEB, API_PROJECT),
    )

    const write = (await sync(connection)).get(workspace)

    expect(snyk.reads.filter((read) => read === "policies")).toHaveLength(1)
    expect(contentOf(write)).toContain("### Finding asset-1")
    expect(contentOf(write)).toContain("> Test code.")
    expect(contentOf(write)).not.toContain("asset-2")
    expect(contentOf(write)).toContain("Snyk ignores 1 more issue,")
    expect(contentOf(write, API_PROJECT)).toContain("### Finding asset-1")
  })

  it.each([
    ["projects", "projects"],
    ["the second page of the issues", `issues:${WEB}:2`],
    ["the ignores", `ignores:${WEB}`],
    ["the policies", "policies"],
  ])(
    "changes no file of the project after a failed read of %s, and says so",
    async (_name, read) => {
      const connection = await connect()
      const workspace = await addSource(
        connection,
        `snyk-partial-${read.replace(/[^a-z0-9]/g, "")}`.slice(0, 40),
        scopeOf(WEB),
      )
      const first = (await sync(connection)).get(workspace)
      // One more accepted issue, whose decision is in a policy.
      snyk.issues.get(WEB)?.push({
        key: "code-1",
        title: "Finding",
        ignored: true,
        type: "code",
        assetKey: "asset-1",
      })
      for (const status of [500, 403, 404]) {
        snyk.status = new Map([[read, status]])
        const write = (await sync(connection, first)).get(workspace)
        expect(write?.files ?? []).toEqual([])
        expect(write?.deletePaths ?? []).toEqual([])
        expect((await statusOf(connection, scopeOf(WEB)))?.detail).toMatch(
          status === 500
            ? /^web: The Snyk read of the .* failed \(500\)\. ctxpipe keeps/
            : /^web: Snyk/,
        )
        snyk.status.clear()
        // "Sync now" tells the same as the daily sync.
        await sync(connection, first, { manual: true })
        expect(await statusOf(connection, scopeOf(WEB))).toBeNull()
      }
    },
  )

  it("says which part a source cannot read, keeps the source in sync, and clears the problem after a good read", async () => {
    const connection = await connect()
    const scope = scopeOf(WEB, API_PROJECT)
    const workspace = await addSource(connection, "snyk-refused", scope)
    const first = (await sync(connection)).get(workspace)
    snyk.status.set(`ignores:${WEB}`, 403)
    snyk.projects.set(API_PROJECT, "acme/api:build.gradle")

    vi.useFakeTimers({ toFake: ["Date"] })
    for (let day = 1; day <= 5; day += 1) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, day)))
      const write = (await sync(connection, first)).get(workspace)
      // The other project still syncs, also after three failed days.
      expect(write?.files.map(({ path }) => path)).toEqual([
        `${root(API_PROJECT)}project.md`,
      ])
      expect(write?.deletePaths).toEqual([])
    }
    expect(
      (
        await listWorkspaceSourceRows({
          orgId: seed.orgId,
          workspaceId: workspace,
        })
      )[0]?.status,
    ).toBe("ok")
    expect(await statusOf(connection, scope)).toEqual({
      status: "out_of_access",
      detail: expect.stringMatching(/^web: Snyk refuses the ignores/),
    })
    // Another source of the connection does not show the problem.
    expect(await statusOf(connection, scopeOf(API_PROJECT))).toBeNull()

    snyk.status.clear()
    await sync(connection, first)
    expect(await statusOf(connection, scope)).toBeNull()
  })

  it("keeps the files of a project that Snyk does not have any more, and says so", async () => {
    const connection = await connect()
    const workspace = await addSource(connection, "snyk-gone", scopeOf(WEB))
    const first = (await sync(connection)).get(workspace)
    snyk.projects.delete(WEB)

    const write = (await sync(connection, first)).get(workspace)

    expect(write?.deletePaths ?? []).toEqual([])
    expect((await statusOf(connection, scopeOf(WEB)))?.detail).toMatch(
      /does not have this project any more/,
    )
  })

  it("stops at a rate limit that does not end, and asks for no other project", async () => {
    const connection = await connect()
    const workspace = await addSource(
      connection,
      "snyk-limit",
      scopeOf(WEB, API_PROJECT),
    )
    const first = (await sync(connection)).get(workspace)
    snyk.reads.length = 0
    snyk.status.set(`issues:${WEB}`, 429)

    const write = (await sync(connection, first)).get(workspace)

    expect(snyk.reads).toEqual([
      "projects",
      "organization",
      ...Array(4).fill(`issues:${WEB}`),
    ])
    expect(write?.files ?? []).toEqual([])
    expect(write?.deletePaths ?? []).toEqual([])
    expect((await storedConfig(connection)).status).toBe("installed")
    // The project that the sync did not reach also has the reason.
    expect((await statusOf(connection, scopeOf(API_PROJECT)))?.detail).toMatch(
      /^api: Snyk limits the requests/,
    )
  })

  it("marks the connection revoked when Snyk refuses its token, and keeps every file", async () => {
    const connection = await connect()
    const workspace = await addSource(
      connection,
      "snyk-revoked",
      scopeOf(WEB, API_PROJECT),
    )
    const first = (await sync(connection)).get(workspace)
    snyk.tokenRefused = true

    const write = (await sync(connection, first)).get(workspace)

    expect(write?.deletePaths ?? []).toEqual([])
    expect((await storedConfig(connection)).status).toBe("revoked")
    expect(await statusOf(connection, scopeOf(WEB))).toEqual({
      status: "out_of_access",
      detail: expect.stringMatching(/Reconnect Snyk/),
    })
    // A later sync does not call Snyk with the refused token.
    snyk.reads.length = 0
    await sync(connection)
    expect(snyk.reads).toEqual([])
  })

  it("gives no files to a source that names the project under another organization", async () => {
    const other = "0a000000-0000-4000-8000-00000000000b"
    snyk.otherOrganization = other
    const connection = await connect()
    const right = await addSource(connection, "snyk-right", scopeOf(WEB))
    const wrongScope: SnykSourceScope = {
      projects: [{ id: WEB, organization: other, name: "web" }],
    }
    const wrong = await addSource(connection, "snyk-wrong", wrongScope)

    const writes = await sync(connection)

    expect(contentOf(writes.get(right))).toContain("Accepted XSS")
    expect(writes.get(wrong)?.files ?? []).toEqual([])
    expect((await statusOf(connection, wrongScope))?.detail).toMatch(
      /does not have this project/,
    )
  })

  it("removes the folder of a project that no source selects any more", async () => {
    const connection = await connect()
    const workspaceId = await addSource(connection, "snyk-cut", scopeOf(WEB))
    const writes: WorkspaceSliceWrite[] = []
    await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId,
      revision: "b".repeat(40),
      removed: [
        {
          provider: "snyk",
          connectionId: connection,
          scope: scopeOf(WEB, API_PROJECT),
        },
      ],
      adapters: { snyk: snykSourceAdapter },
      write: async (write) => {
        writes.push(write)
      },
    })
    expect(writes).toMatchObject([
      { files: [], ownedPrefixes: [root(API_PROJECT)], keepPrefixes: [] },
    ])
  })

  it("does not give a connection to another organization", async () => {
    const connection = await connect()
    await expect(
      snykSourceAdapter.fetch({
        orgId: "org_other",
        connectionId: connection,
        scopes: [scopeOf(WEB)],
        env,
        countFailures: true,
      }),
    ).rejects.toThrow("The Snyk connection does not exist")
    expect(snyk.reads).toEqual([])
  })
})
