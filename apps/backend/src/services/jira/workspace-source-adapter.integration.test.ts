import { createHash } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"

import { HttpResponse, http } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { SOURCE_ITEM_MAX_TRIES } from "../../domain/workspace-sources/sync-items.js"
import {
  cleanupRemovedSources,
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  deleteJiraConnection,
  getJiraConnection,
} from "../../models/jira-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { jiraIssue } from "../../test/jira-issue.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { jiraSourceEventFromPayload } from "./source-event.js"
import {
  JIRA_RECONNECT_DETAIL,
  jiraSourceAdapter,
} from "./workspace-source-adapter.js"

// A public IP address: the attachment download resolves it with no DNS server.
const API = "https://[2600::1]/ex/jira/cloud-1"
type Issue = ReturnType<typeof jiraIssue>

/** The Jira site that msw serves. */
const site = {
  projects: new Map<string, { id: string; key: string; type?: string }>(),
  issues: [] as Issue[],
  token: "token-1",
  /** Answers one search with this status, then works again. */
  failSearch: 0,
  failAttachments: false,
  reads: [] as string[],
}
function reset() {
  site.projects = new Map([
    ["ENG", { id: "10000", key: "ENG" }],
    ["OPS", { id: "10001", key: "OPS" }],
  ])
  site.issues = [issue("ENG-1"), issue("ENG-2"), issue("OPS-1")]
  site.token = "token-1"
  site.failSearch = 0
  site.failAttachments = false
  site.reads = []
}
function issue(key: string, fields: Record<string, unknown> = {}): Issue {
  const [project = "", number = ""] = key.split("-")
  return jiraIssue(
    { parent: null, issuelinks: [], ...fields },
    { id: `${project === "ENG" ? 1 : 2}${number.padStart(4, "0")}`, key },
  )
}

useMswServer(
  // A RegExp: the path pattern of msw cannot hold an IPv6 host.
  http.all(
    /^https:\/\/\[2600::1\]\/ex\/jira\/cloud-1\//,
    async ({ request }) => {
      const url = new URL(request.url)
      const path = url.pathname.slice("/ex/jira/cloud-1/rest/api/3".length)
      site.reads.push(path)
      if (request.headers.get("authorization") !== `Bearer ${site.token}`)
        return new HttpResponse(null, { status: 401 })
      const body = (request.method === "POST" ? await request.json() : {}) as {
        jql?: string
        nextPageToken?: string
        issueIdsOrKeys?: string[]
      }
      if (path === "/serverInfo")
        return HttpResponse.json({ baseUrl: "https://acme.atlassian.net" })
      if (path === "/field")
        return HttpResponse.json([
          { id: "customfield_10031", name: "Severity", custom: true },
        ])
      if (path.startsWith("/project/")) {
        const project = site.projects.get(path.slice("/project/".length))
        return project
          ? HttpResponse.json({
              id: project.id,
              key: project.key,
              name: `Project ${project.key}`,
              projectTypeKey: project.type ?? "software",
            })
          : new HttpResponse(null, { status: 404 })
      }
      if (path === "/search/jql") {
        if (site.failSearch && body.nextPageToken) {
          site.failSearch -= 1
          return new HttpResponse(null, {
            status: 429,
            headers: { "retry-after": "0.01" },
          })
        }
        const id = /project = (\d+)/.exec(body.jql ?? "")?.[1]
        const key = [...site.projects.values()].find((p) => p.id === id)?.key
        const all = site.issues.filter((i) => i.fields.project.key === key)
        const at = Number(body.nextPageToken ?? 0)
        return HttpResponse.json({
          issues: all.slice(at, at + 100),
          ...(at + 100 < all.length ? { nextPageToken: `${at + 100}` } : {}),
        })
      }
      if (path.startsWith("/attachment/content/"))
        return site.failAttachments
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.text("log")
      if (path === "/issue/bulkfetch")
        return HttpResponse.json({
          issues: site.issues.filter((i) =>
            body.issueIdsOrKeys?.includes(i.id),
          ),
        })
      throw new Error(`Unexpected ${request.method} ${path}`)
    },
  ),
)

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const addConnection = (token = "token-1") =>
  seed.addConnection("jira", {
    status: "installed",
    cloudId: "cloud-1",
    apiBaseUrl: API,
    installationId: crypto.randomUUID(),
    appId: "ari:cloud:ecosystem::app/app-1",
    appSystemTokenEnc: encryptConnectionSecret(token, env),
  })

async function addSource(
  connectionId: string,
  slug: string,
  scope: { projects: string[]; customFields?: string[] },
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "jira",
        connectionId,
        scope,
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

/** The files of each Workspace, as the writes leave them. */
const repositories = new Map<string, Map<string, string>>()

/** One sync. It applies the writes, so the next sync finds the files. */
async function sync(
  connectionId: string,
  workspaceId: string,
  event?: unknown,
) {
  const files = repositories.get(workspaceId) ?? new Map<string, string>()
  repositories.set(workspaceId, files)
  const writes: WorkspaceSliceWrite[] = []
  await withLogger(createLogger({ test: "jira-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: jiraSourceAdapter,
      event,
      readExisting: async (id) =>
        [...(repositories.get(id as string) ?? files)].map(
          ([path, content]) => ({ path, sha: blobSha(content) }),
        ),
      write: async (write) => {
        writes.push(write)
      },
    }),
  )
  const write = writes.find((item) => item.workspaceId === workspaceId)
  for (const path of write?.deletePaths ?? []) files.delete(path)
  for (const file of write?.files ?? []) files.set(file.path, file.content)
  return { write, files, paths: [...files.keys()].sort() }
}

const blobSha = (content: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex")
const file = (key: string) =>
  `jira/projects/${key.split("-")[0]}/issues/${key}.md`
const event = (eventType: string, payload: object) =>
  jiraSourceEventFromPayload(eventType, payload)

beforeAll(async () => {
  seed = await seedSourcesOrg("wsrc_jira")
  env = parseEnv(process.env)
  // The attachment download imports https.request by name: give it the msw copy.
  syncBuiltinESMExports()
  reset()
})
afterEach(() => {
  vi.useRealTimers()
  reset()
})
afterAll(() => seed.cleanup())

describe("Jira full sync (Postgres + msw)", () => {
  it("writes the project and its issues, and only what changed the next time", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-full", {
      projects: ["ENG"],
    })
    const first = await sync(connection, workspace)
    expect(first.paths).toEqual([
      file("ENG-1"),
      file("ENG-2"),
      "jira/projects/ENG/project.md",
    ])

    site.issues = [issue("ENG-2", { summary: "A new summary" }), issue("ENG-3")]
    const second = await sync(connection, workspace)
    expect(second.write?.files.map((item) => item.path).sort()).toEqual([
      file("ENG-2"),
      file("ENG-3"),
    ])
    expect(second.write?.deletePaths).toEqual([file("ENG-1")])

    // Nothing changed: no write.
    expect((await sync(connection, workspace)).write?.files ?? []).toEqual([])
  })

  it("gives each Workspace its own projects and custom fields", async () => {
    site.issues = [issue("ENG-1", { customfield_10031: { value: "High" } })]
    const connection = await addConnection()
    const plain = await addSource(connection, "jira-plain-fields", {
      projects: ["ENG"],
    })
    const custom = await addSource(connection, "jira-custom-fields", {
      projects: ["ENG", "OPS"],
      customFields: ["customfield_10031"],
    })
    expect(
      (await sync(connection, plain)).files.get(file("ENG-1")),
    ).not.toContain("Severity")
    const both = await sync(connection, custom)
    expect(both.files.get(file("ENG-1"))).toContain("## Severity\n\nHigh")
    expect(both.paths).toContain("jira/projects/OPS/project.md")
  })

  it("writes no part of a project whose read fails, for each list of custom fields", async () => {
    const connection = await addConnection()
    const plain = await addSource(connection, "jira-part-plain", {
      projects: ["ENG"],
    })
    const custom = await addSource(connection, "jira-part-custom", {
      projects: ["ENG"],
      customFields: ["customfield_10031"],
    })
    site.issues = Array.from({ length: 150 }, (_, index) =>
      issue(`ENG-${index + 1}`),
    )
    site.failSearch = 100
    expect((await sync(connection, plain)).paths).toEqual([])
    expect((await sync(connection, custom)).paths).toEqual([])
    site.failSearch = 0
    expect((await sync(connection, custom)).paths).toHaveLength(151)
  })

  it("keeps the newest issues when the text of a project is over the limit, and says so", async () => {
    // Jira gives the newest issue first. Each one has 100,000 characters.
    const summary = "Large"
    const body = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "word ".repeat(20_000) }],
        },
      ],
    }
    site.issues = Array.from({ length: 900 }, (_, index) =>
      issue(`ENG-${900 - index}`, { summary, description: body }),
    )
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-over-limit", {
      projects: ["ENG"],
    })
    const { files, paths } = await sync(connection, workspace)
    expect(paths).toContain(file("ENG-900"))
    expect(paths).not.toContain(file("ENG-1"))
    const oldest = Math.min(
      ...paths
        .flatMap((path) => /ENG-(\d+)\.md$/.exec(path)?.[1] ?? [])
        .map(Number),
    )
    expect(files.get("jira/projects/ENG/project.md")).toContain(
      `back to ENG-${oldest}.`,
    )
    const bytes = [...files]
      .filter(([path]) => path.includes("/issues/"))
      .reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0)
    expect(bytes).toBeLessThanOrEqual(64 * 1024 * 1024)
    expect(bytes).toBeGreaterThan(63 * 1024 * 1024)
  })

  it("mirrors no issue when the newest one alone is over the limit, and says so", async () => {
    // Each `*` gets a backslash, so the file is larger than the answer of Jira.
    const body = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "*".repeat(50_000) }],
        },
      ],
    }
    const comments = Array.from({ length: 700 }, (_, index) => ({
      id: String(index + 1),
      body,
    }))
    site.issues = [
      issue("ENG-2", { comment: { total: comments.length, comments } }),
      issue("ENG-1"),
    ]
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-one-over-limit", {
      projects: ["ENG"],
    })
    const { files, paths } = await sync(connection, workspace)
    expect(paths).toEqual(["jira/projects/ENG/project.md"])
    expect(files.get("jira/projects/ENG/project.md")).toContain(
      "The folder has no issues.",
    )
  })

  it("syncs an empty project", async () => {
    site.issues = []
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-empty", {
      projects: ["ENG"],
    })
    expect((await sync(connection, workspace)).paths).toEqual([
      "jira/projects/ENG/project.md",
    ])
  })

  it("syncs a project with thousands of issues, 100 in one request, through a rate limit", async () => {
    site.issues = Array.from({ length: 2_500 }, (_, index) =>
      issue(`ENG-${index + 1}`),
    )
    site.failSearch = 2
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-large", {
      projects: ["ENG"],
    })
    expect((await sync(connection, workspace)).paths).toHaveLength(2_501)
    // 25 pages, and the two that the rate limit refused. No page came again.
    expect(site.reads.filter((path) => path === "/search/jql")).toHaveLength(27)
  })

  it("leaves out an issue with a security level, and removes one that gets a level", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-security", {
      projects: ["ENG"],
    })
    site.issues = [issue("ENG-1"), issue("ENG-2", { security: { id: "1" } })]
    expect((await sync(connection, workspace)).paths).not.toContain(
      file("ENG-2"),
    )
    site.issues = [issue("ENG-1", { security: { id: "1" } })]
    const { paths } = await sync(
      connection,
      workspace,
      event("avi:jira:updated:issue", { issue: { id: "10001", key: "ENG-1" } }),
    )
    expect(paths).toEqual(["jira/projects/ENG/project.md"])
  })

  it("copies an attachment one time", async () => {
    site.issues = [
      issue("ENG-1", {
        attachment: [{ id: "501", filename: "app.log", size: 3 }],
      }),
    ]
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-attachment", {
      projects: ["ENG"],
    })
    const path = "jira/projects/ENG/issues/ENG-1/assets/501--app.log"
    expect((await sync(connection, workspace)).paths).toContain(path)
    expect((await sync(connection, workspace)).paths).toContain(path)
    expect(
      site.reads.filter((read) => read.startsWith("/attachment/")),
    ).toHaveLength(1)

    site.issues = [issue("ENG-1")]
    expect((await sync(connection, workspace)).paths).not.toContain(path)
  })

  it("does not link an attachment in a Workspace that has no copy of it", async () => {
    site.issues = [
      issue("ENG-1", {
        attachment: [{ id: "501", filename: "app.log", size: 3 }],
      }),
    ]
    const connection = await addConnection()
    const first = await addSource(connection, "jira-asset-first", {
      projects: ["ENG"],
    })
    const path = "jira/projects/ENG/issues/ENG-1/assets/501--app.log"
    expect((await sync(connection, first)).paths).toContain(path)

    const second = await addSource(connection, "jira-asset-second", {
      projects: ["ENG"],
    })
    site.failAttachments = true
    const without = await sync(connection, second)
    expect(without.paths).not.toContain(path)
    expect(without.files.get(file("ENG-1"))).toContain(
      "app.log (not copied, open the issue in Jira)",
    )
    // The first Workspace keeps its copy.
    expect((await sync(connection, first)).paths).toContain(path)

    site.failAttachments = false
    const { files, paths } = await sync(connection, second)
    expect(paths).toContain(path)
    expect(files.get(file("ENG-1"))).toContain("](ENG-1/assets/501--app.log)")
  })

  it("keeps the files of a renamed project, and tells the new key", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-renamed", {
      projects: ["ENG"],
    })
    const { paths } = await sync(connection, workspace)
    site.projects.set("ENG", { id: "10000", key: "PLAT" })

    vi.useFakeTimers({ toFake: ["Date"] })
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 14, cycle * 2)))
      expect((await sync(connection, workspace)).paths).toEqual(paths)
    }
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: workspace,
    })
    expect(row).toMatchObject({
      status: "out_of_access",
      statusDetail: expect.stringContaining("now has the key PLAT"),
    })
  })
})

describe("Jira webhook sync (Postgres + msw)", () => {
  async function synced(slug: string, projects = ["ENG"]) {
    const connection = await addConnection()
    const workspace = await addSource(connection, slug, { projects })
    await sync(connection, workspace)
    site.reads = []
    return { connection, workspace }
  }

  it("reads only the changed issue", async () => {
    const { connection, workspace } = await synced("jira-ev-one")
    site.issues = [issue("ENG-1", { summary: "Changed" }), issue("ENG-2")]
    const { write } = await sync(
      connection,
      workspace,
      event("avi:jira:updated:issue", { issue: { id: "10001", key: "ENG-1" } }),
    )
    expect(write?.files.map((item) => item.path)).toEqual([file("ENG-1")])
    expect(write?.deletePaths ?? []).toEqual([])
    expect(site.reads.sort()).toEqual([
      "/field",
      "/issue/bulkfetch",
      "/serverInfo",
    ])
  })

  it("writes nothing of a project that became a service project", async () => {
    const { connection, workspace } = await synced("jira-ev-service")
    site.reads = []
    site.issues = [
      issue("ENG-3", {
        project: { id: "10000", key: "ENG", projectTypeKey: "service_desk" },
        summary: "A request of a customer",
        attachment: [{ id: "502", filename: "request.log" }],
      }),
    ]
    const { write, paths } = await sync(
      connection,
      workspace,
      event("avi:jira:created:issue", { issue: { id: "10003", key: "ENG-3" } }),
    )
    expect(write?.files ?? []).toEqual([])
    expect(paths).not.toContain(file("ENG-3"))
    expect(
      site.reads.filter((read) => read.startsWith("/attachment/")),
    ).toEqual([])
  })

  it("deletes a deleted issue with its attachments", async () => {
    site.issues = [
      issue("ENG-1", { attachment: [{ id: "501", filename: "app.log" }] }),
      issue("ENG-2"),
    ]
    const { connection, workspace } = await synced("jira-ev-delete")
    const { paths } = await sync(
      connection,
      workspace,
      event("avi:jira:deleted:issue", { issue: { id: "10001", key: "ENG-1" } }),
    )
    expect(paths).toEqual([file("ENG-2"), "jira/projects/ENG/project.md"])
  })

  it.each([
    ["a selected project", ["ENG", "OPS"], true],
    ["a project that is not selected", ["ENG"], false],
  ])("moves an issue to %s", async (_name, projects, selected) => {
    const { connection, workspace } = await synced(
      `jira-ev-move-${selected}`,
      projects,
    )
    // The id stays, and the key changes.
    site.issues = [
      issue("ENG-2"),
      { ...issue("OPS-9"), id: "10001" },
      issue("OPS-1"),
    ]
    const { paths } = await sync(
      connection,
      workspace,
      event("avi:jira:updated:issue", {
        issue: { id: "10001", key: "OPS-9" },
        jiraEventTypeName: "issue_moved",
        changelog: { items: [{ field: "Key", fromString: "ENG-1" }] },
      }),
    )
    expect(paths).not.toContain(file("ENG-1"))
    expect(paths.includes(file("OPS-9"))).toBe(selected)
    expect(paths).toContain(file("ENG-2"))
  })
})

describe("Jira access (Postgres + msw)", () => {
  it("keeps every file when Jira refuses the token, and shows a reconnect", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-revoked", {
      projects: ["ENG"],
    })
    const { paths } = await sync(connection, workspace)
    site.token = "another"
    expect((await sync(connection, workspace)).paths).toEqual(paths)
    expect((await getJiraConnection(seed.orgId, connection))?.status).toBe(
      "revoked",
    )
    expect(
      await jiraSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { projects: ["ENG"] },
      }),
    ).toEqual({ status: "out_of_access", detail: JIRA_RECONNECT_DETAIL })
    site.reads = []
    await sync(connection, workspace)
    expect(site.reads).toEqual([])
  })

  it("names each project that a source cannot use", async () => {
    site.projects.set("HELP", { id: "3", key: "HELP", type: "service_desk" })
    site.projects.set("OLD", { id: "4", key: "NEW" })
    const connection = await addConnection()
    const detail = await jiraSourceAdapter.checkAccess?.({
      orgId: seed.orgId,
      connectionId: connection,
      scope: { projects: ["ENG", "GONE", "HELP", "OLD"] },
      env,
    })
    expect(String(detail).split("; ")).toEqual([
      expect.stringContaining("cannot read the Jira project GONE"),
      expect.stringContaining("HELP is a service project"),
      expect.stringContaining("now has the key NEW"),
    ])
  })

  it("cleans up only the projects of a removed source", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-cleanup", {
      projects: ["OPS"],
    })
    const writes: WorkspaceSliceWrite[] = []
    await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId: workspace,
      revision: "b".repeat(40),
      removed: [
        {
          provider: "jira",
          connectionId: connection,
          scope: { projects: ["ENG", "OPS"] },
        },
      ],
      adapters: { jira: jiraSourceAdapter },
      write: async (write) => {
        writes.push(write)
      },
    })
    expect(writes).toMatchObject([{ ownedPrefixes: ["jira/projects/ENG/"] }])
  })

  it("stops when the connection is removed", async () => {
    const connection = await addConnection()
    const workspace = await addSource(connection, "jira-removed", {
      projects: ["ENG"],
    })
    const { paths } = await sync(connection, workspace)
    expect(await deleteJiraConnection(seed.orgId, connection)).toBe(true)
    site.reads = []
    await sync(connection, workspace).catch(() => undefined)
    expect(site.reads).toEqual([])
    expect([...(repositories.get(workspace)?.keys() ?? [])].sort()).toEqual(
      paths,
    )
  })
})
