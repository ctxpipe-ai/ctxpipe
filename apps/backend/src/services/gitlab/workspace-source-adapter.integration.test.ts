import { createHash } from "node:crypto"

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
  syncConnectionSources,
  type WorkspaceSliceWrite,
} from "../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import { getGitlabConnectionConfig } from "../../models/gitlab-connector.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import type { GitlabSourceEvent } from "./source-event.js"
import { gitlabSourceAdapter } from "./workspace-source-adapter.js"

const at = "2026-12-01T00:00:00Z"
const LAST = { hasNextPage: false, endCursor: null }

const item = (iid: string, webUrl: string) => ({
  iid,
  title: `Item ${iid}`,
  description: "Text",
  webUrl,
  createdAt: at,
  updatedAt: at,
  author: { name: "Robin Lee" },
  labels: { nodes: [{ title: "bug" }] },
  notes: { nodes: [], pageInfo: { hasPreviousPage: false } },
})

/** The GitLab projects and groups that msw serves. */
const gl = {
  mergeRequests: new Map<string, string[]>(),
  issues: new Map<string, string[]>(),
  epics: new Map<string, string[]>(),
  status: 200,
  reads: [] as string[],
}

type Variables = { path?: string; iids?: string[] | null }

function answer(query: string, { path = "", iids }: Variables) {
  const kind = query.includes("mergeRequests(")
    ? "mergeRequests"
    : query.includes("workItems(")
      ? "epics"
      : "issues"
  gl.reads.push(`${kind}:${path}${iids ? `:${iids.join(",")}` : ""}`)
  const found = gl[kind].get(path)?.filter((iid) => !iids || iids.includes(iid))
  if (kind === "epics")
    return {
      group: found && {
        workItems: {
          nodes: found.map((iid) => {
            const { labels, notes, ...epic } = item(
              iid,
              `https://gitlab.com/groups/${path}/-/epics/${iid}`,
            )
            return {
              ...epic,
              state: "OPEN",
              confidential: false,
              closedAt: null,
              features: { labels: { labels }, notes: { notes } },
            }
          }),
          pageInfo: LAST,
        },
      },
    }
  if (!found) return { project: null }
  if (kind === "issues")
    return {
      project: {
        issuesEnabled: true,
        issues: {
          nodes: found.map((iid) => ({
            ...item(iid, `https://gitlab.com/${path}/-/issues/${iid}`),
            state: "opened",
            confidential: false,
            closedAt: null,
          })),
          pageInfo: LAST,
        },
      },
    }
  return {
    project: {
      mergeRequestsEnabled: true,
      userPermissions: { readMergeRequest: true },
      mergeRequests: {
        nodes: found.map((iid) => ({
          ...item(iid, `https://gitlab.com/${path}/-/merge_requests/${iid}`),
          state: "merged",
          mergedAt: at,
          mergeUser: null,
          sourceBranch: "fix",
          targetBranch: "main",
          approvedBy: { nodes: [] },
          diffStats: [{ path: "src/index.ts" }],
        })),
        pageInfo: LAST,
      },
    },
  }
}

const server = useMswServer()

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>

const addConnection = () =>
  seed.addConnection("gitlab", {
    tokenName: "reader",
    tokenExpiresAt: null,
    accessTokenEnc: encryptConnectionSecret("token-1", env),
    signingTokens: [],
    status: "installed",
  })

async function addSource(
  connectionId: string,
  slug: string,
  scope: { projects?: string[]; groups?: string[] },
) {
  const workspaceId = await seed.addWorkspace(slug)
  await replaceWorkspaceSourceRows({
    orgId: seed.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: [
      {
        sourceKey: slug,
        provider: "gitlab",
        connectionId,
        scope,
        status: "ok",
        statusDetail: null,
      },
    ],
  })
  return workspaceId
}

async function sync(
  connectionId: string,
  blobs: Array<{ path: string; sha: string }> = [],
  event?: GitlabSourceEvent,
) {
  const writes: WorkspaceSliceWrite[] = []
  await withLogger(createLogger({ test: "gitlab-sources" }), () =>
    syncConnectionSources({
      orgId: seed.orgId,
      connectionId,
      env,
      adapter: gitlabSourceAdapter,
      event,
      readExisting: async () => blobs,
      write: async (write) => {
        writes.push(write)
      },
    }),
  )
  return new Map(writes.map((write) => [write.workspaceId, write]))
}

const paths = (write: WorkspaceSliceWrite | undefined) =>
  (write?.files ?? []).map((file) => file.path).sort()

const blob = (path: string, content = "old") => ({
  path,
  sha: createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex"),
})

const statusOf = async (connectionId: string) =>
  (await getGitlabConnectionConfig(seed.orgId, connectionId))?.status

describe("GitLab source adapter (Postgres + msw)", () => {
  beforeAll(async () => {
    seed = await seedSourcesOrg("wsrc_gitlab")
    env = parseEnv(process.env)
  })
  afterEach(() => {
    vi.useRealTimers()
    gl.status = 200
    gl.reads.length = 0
    for (const kind of ["mergeRequests", "issues", "epics"] as const)
      gl[kind].clear()
  })
  afterAll(() => seed.cleanup())

  function serve() {
    server.use(
      http.post("https://gitlab.com/api/graphql", async ({ request }) => {
        if (gl.status !== 200)
          return HttpResponse.json({}, { status: gl.status })
        expect(request.headers.get("authorization")).toBe("Bearer token-1")
        const { query, variables } = (await request.json()) as {
          query: string
          variables: Variables
        }
        return HttpResponse.json({ data: answer(query, variables) })
      }),
    )
  }

  it("reads each project and group once and gives each Workspace its own", async () => {
    serve()
    gl.mergeRequests.set("acme/web", ["12"]).set("acme/platform/api", ["7"])
    gl.issues.set("acme/web", ["12"]).set("acme/platform/api", [])
    gl.epics.set("acme", ["3"])
    const connection = await addConnection()
    const web = await addSource(connection, "gl-web", {
      projects: ["Acme/web"],
    })
    const both = await addSource(connection, "gl-both", {
      projects: ["acme/web", "acme/platform/api"],
      groups: ["acme"],
    })

    const writes = await sync(connection)

    expect(gl.reads.sort()).toEqual([
      "epics:acme",
      "issues:acme/platform/api",
      "issues:acme/web",
      "mergeRequests:acme/platform/api",
      "mergeRequests:acme/web",
    ])
    expect(paths(writes.get(web))).toEqual([
      "gitlab/issues/acme/web/12.md",
      "gitlab/merge-requests/acme/web/12.md",
    ])
    expect(paths(writes.get(both))).toEqual([
      "gitlab/epics/acme/-/3.md",
      "gitlab/issues/acme/web/12.md",
      "gitlab/merge-requests/acme/platform/api/7.md",
      "gitlab/merge-requests/acme/web/12.md",
    ])
  })

  it("reads only the changed items of an event, and removes one that GitLab hides now", async () => {
    serve()
    gl.mergeRequests.set("acme/web", ["12", "13"])
    // Issue 5 became confidential: GitLab does not give it any more.
    gl.issues.set("acme/web", ["6"])
    const connection = await addConnection()
    const web = await addSource(connection, "gl-event", {
      projects: ["acme/web"],
    })
    const other = await addSource(connection, "gl-event-other", {
      projects: ["acme/other"],
    })
    const change = (kind: "mergeRequest" | "issue", iid: string) => ({
      project: "acme/web",
      kind,
      iid,
    })

    const writes = await sync(
      connection,
      [
        blob("gitlab/issues/acme/web/5.md"),
        blob("gitlab/issues/acme/web/6.md"),
        blob("gitlab/merge-requests/acme/web/12.md"),
      ],
      { changes: [change("mergeRequest", "13"), change("issue", "5")] },
    )

    expect(gl.reads.sort()).toEqual([
      "issues:acme/web:5",
      "mergeRequests:acme/web:13",
    ])
    expect(paths(writes.get(web))).toEqual([
      "gitlab/merge-requests/acme/web/13.md",
    ])
    expect(writes.get(web)?.deletePaths).toEqual([
      "gitlab/issues/acme/web/5.md",
    ])
    expect(writes.has(other)).toBe(false)
  })

  it("writes no file that did not change, and deletes an item that left", async () => {
    serve()
    gl.mergeRequests.set("acme/web", ["12"])
    gl.issues.set("acme/web", ["6"])
    const connection = await addConnection()
    const web = await addSource(connection, "gl-patch", {
      projects: ["acme/web"],
    })
    const first = (await sync(connection)).get(web)?.files ?? []
    const issue = first.find((file) => file.path.includes("/issues/"))

    const write = (
      await sync(connection, [
        blob("gitlab/issues/acme/web/6.md", issue?.content),
        blob("gitlab/issues/acme/web/5.md"),
      ])
    ).get(web)

    expect(paths(write)).toEqual(["gitlab/merge-requests/acme/web/12.md"])
    expect(write?.deletePaths).toEqual(["gitlab/issues/acme/web/5.md"])
  })

  it("keeps the files of a project that it cannot read, then marks the source", async () => {
    serve()
    gl.mergeRequests.set("acme/web", ["12"])
    gl.issues.set("acme/web", [])
    const connection = await addConnection()
    const mixed = await addSource(connection, "gl-missing", {
      projects: ["acme/web", "acme/gone"],
    })

    vi.useFakeTimers({ toFake: ["Date"] })
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 2, cycle * 2)))
      const write = (await sync(connection)).get(mixed)
      expect(paths(write)).toEqual(["gitlab/merge-requests/acme/web/12.md"])
      expect(write?.keepPrefixes).toContain("gitlab/issues/acme/gone/")
    }

    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: mixed,
    })
    expect(row?.status).toBe("out_of_access")
    expect(row?.statusDetail).toContain("acme/gone")
  })

  it("keeps the count of an unreadable project while events of another project sync", async () => {
    serve()
    gl.mergeRequests.set("acme/web", ["12"])
    gl.issues.set("acme/web", [])
    const connection = await addConnection()
    await addSource(connection, "gl-counted-web", { projects: ["acme/web"] })
    const gone = await addSource(connection, "gl-counted-gone", {
      projects: ["acme/gone"],
    })
    vi.useFakeTimers({ toFake: ["Date"] })
    for (let cycle = 1; cycle <= SOURCE_ITEM_MAX_TRIES; cycle += 1) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 3, cycle * 2)))
      await sync(connection)
      await sync(connection, [], {
        changes: [{ project: "acme/web", kind: "mergeRequest", iid: "12" }],
      })
    }
    const [row] = await listWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: gone,
    })
    expect(row?.status).toBe("out_of_access")
  })

  it("keeps every file and asks for a reconnect when GitLab refuses the token", async () => {
    serve()
    const connection = await addConnection()
    const web = await addSource(connection, "gl-revoked", {
      projects: ["acme/web"],
    })
    gl.status = 401

    const writes = await sync(connection)

    expect(writes.has(web)).toBe(false)
    expect(await statusOf(connection)).toBe("revoked")
    expect(
      await gitlabSourceAdapter.syncStatus?.({
        orgId: seed.orgId,
        connectionId: connection,
        scope: { projects: ["acme/web"] },
      }),
    ).toEqual({
      status: "out_of_access",
      detail: expect.stringMatching(/Reconnect GitLab/),
    })
  })
})
