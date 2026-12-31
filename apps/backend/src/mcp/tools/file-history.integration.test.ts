import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { initDb, withOrgDbContext } from "../../db/client.js"
import { knowledgeBranchHeads } from "../../db/schema/knowledge_state.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { projectKnowledgePlane } from "../../knowledge-plane/writer.js"
import {
  createKnowledgeStore,
  type KnowledgeStore,
} from "../../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../../knowledge-store/migrate.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { renderGithubPullRequest } from "../../services/github/pull-request-mirror/converter.js"
import type { GithubPullRequestSnapshot } from "../../services/github/pull-request-mirror/types.js"
import { startClickHouse, userUrl } from "../../test/clickhouse.js"
import { shopIssue } from "../../test/github-issue.js"
import { Remote } from "../../test/knowledge-remote.js"
import {
  embeddingModelServer,
  seedServedWorkspace,
} from "../../test/knowledge-search-fixture.js"
import { callTool, connectToolClient } from "../../test/mcp-tool-client.js"
import { insertLinkedRepositoryRows } from "../../test/workspace-links-fixture.js"
import { TOOL_ERROR_META_KEY } from "../framework/tool-result.js"
import { fileHistoryTool } from "./file-history.js"

/*
 * `file_history` through the MCP client. The mirror files go through the
 * real projection writer: a real Git remote, Postgres and ClickHouse. msw
 * answers the embedding API.
 */

const LIMITS = "src/limits.ts"

/** The mirror file of a pull request, as the sync writes it. */
function pull(
  repository: string,
  number: number,
  input: Pick<GithubPullRequestSnapshot, "title" | "files"> &
    Partial<GithubPullRequestSnapshot> & { mergedAt?: string },
): Record<string, string> {
  const file = renderGithubPullRequest({
    id: number,
    number,
    repository,
    url: `https://github.com/${repository}/pull/${number}`,
    body: "",
    state: "closed",
    merged: input.mergedAt !== undefined,
    draft: false,
    author: { login: "dev", type: "human" },
    base: { ref: "main", sha: "a".repeat(40) },
    head: { ref: "change", sha: "b".repeat(40) },
    reviewDecision: null,
    labels: [],
    requestedReviewers: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    reviews: [],
    comments: [],
    requiredChecks: [],
    ...input,
  })
  return { [file.path]: file.content }
}
const modified = (...paths: string[]) =>
  paths.map((path) => ({ path, status: "modified" as const }))
const refOf = (repository: string, number: number) =>
  `github/pulls/${repository}/${number}--${number}.md`

type PullRequest = {
  ref: string
  title: string
  state: string
  date: string
  files: { path: string; status: string; previousPath?: string }[]
  moreFiles?: number
  passage?: string
  linked?: { ref: string; title: string; relation: string }[]
}
type History = {
  repository?: string
  noHistory?: string
  incomplete?: string
  served: { branch: string; sha: string }
  pullRequests: PullRequest[]
  cursor?: string
}

const seeds: SeededOrg[] = []
let seed: SeededOrg
let other: SeededOrg
let client: Client
let store: KnowledgeStore
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>
const model = embeddingModelServer()

/** A Workspace whose repository holds `files`, projected by the real writer. */
async function projectedWorkspace(
  org: SeededOrg,
  slug: string,
  linked: string[],
  files: Record<string, string>,
): Promise<string> {
  const remote = await Remote.create()
  const tip = await remote.commit({ "README.md": "# Workspace\n", ...files })
  const { workspaceId } = await seedServedWorkspace({
    seed: org,
    slug,
    sha: tip,
  })
  await withOrgDbContext(org.orgId, (db) =>
    insertLinkedRepositoryRows(
      db,
      linked.map((name) => ({
        orgId: org.orgId,
        workspaceId,
        gitUrl: name.includes("://") ? name : `https://github.com/${name}`,
      })),
    ),
  )
  try {
    await withLogger(createLogger({}), () =>
      projectKnowledgePlane({
        orgId: org.orgId,
        workspaceId,
        remote: { url: remote.url, token: async () => undefined },
        root: "",
        branch: "main",
        defaultTip: null,
        tip,
        store,
        observedAt: new Date(),
      }),
    )
  } finally {
    await remote.remove()
  }
  return workspaceId
}

const call = (args: Record<string, unknown>) =>
  callTool(client, "file_history", {
    org: seed.orgSlug,
    workspace: "shop",
    ...args,
  })
async function history(args: Record<string, unknown>): Promise<History> {
  const result = await call(args)
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
  return result.structuredContent as History
}
const errorOf = (result: CallToolResult) =>
  result._meta?.[TOOL_ERROR_META_KEY] as { code: string; message: string }

describe("file_history through the MCP client", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://search-model.test/v1")
    model.listen({ onUnhandledFrame: "bypass" })
    clickHouse = await startClickHouse()
    const url = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(url, {
      reader: "reader-test",
      writer: "writer-test",
    })
    store = createKnowledgeStore(userUrl(url, "ctxpipe_writer", "writer-test"))
    vi.stubEnv("CLICKHOUSE_URL", userUrl(url, "ctxpipe_reader", "reader-test"))
    seed = await seedOrg()
    seeds.push(seed)
    other = await seedOrg()
    seeds.push(other)

    const issue = shopIssue({
      number: 7,
      title: "Large customers hit the request limit",
      body: "The limit is too low.",
      closed: {
        at: "2026-05-02T00:00:00Z",
        by: ["https://github.com/acme/shop/pull/10"],
      },
    })
    // A quote takes several characters of a result, so five files with such
    // paths are over the budget.
    const quotes = '"'.repeat(900)
    await projectedWorkspace(seed, "shop", ["acme/shop", "acme/web"], {
      ...pull("acme/shop", 3, {
        title: "Add the first limits",
        files: [{ path: "src/old-limits.ts", status: "added" }],
        mergedAt: "2026-02-01T00:00:00Z",
      }),
      ...pull("acme/shop", 5, {
        title: "Rename the limits",
        files: [
          {
            path: LIMITS,
            status: "renamed",
            previousPath: "src/old-limits.ts",
          },
        ],
        mergedAt: "2026-03-01T00:00:00Z",
      }),
      // An attempt from before the rename: a comment changed it later.
      ...pull("acme/shop", 4, {
        title: "Drop the old limits",
        files: modified("src/old-limits.ts"),
        createdAt: "2026-02-10T00:00:00Z",
        updatedAt: "2026-06-15T00:00:00Z",
      }),
      // Another file took the old path after the rename.
      ...pull("acme/shop", 8, {
        title: "A new file with the old name",
        files: [{ path: "src/old-limits.ts", status: "added" }],
        mergedAt: "2026-04-01T00:00:00Z",
      }),
      ...pull("acme/shop", 9, {
        title: "Drop the file with the old name",
        files: modified("src/old-limits.ts"),
        createdAt: "2026-04-02T00:00:00Z",
        updatedAt: "2026-04-03T00:00:00Z",
      }),
      ...pull("acme/shop", 10, {
        title: "Raise the request limit",
        // GitHub gives the line ends, the template and the images as they are.
        body: '<!-- Describe your\r\nchange. -->\r\n\r\n## Why\r\n\r\nLarge customers send more than 100 requests, so the limit is 500 now.\r\n\r\n<img width="9" src="https://example.test/a.png" />',
        files: modified(LIMITS, "src/index.ts"),
        mergedAt: "2026-05-01T00:00:00Z",
        reviews: [
          {
            id: 1,
            author: { login: "lead", type: "human" },
            state: "APPROVED",
            body: "A review text.",
            url: "https://github.com/acme/shop/pull/10#review-1",
            submittedAt: "2026-04-30T00:00:00Z",
          },
        ],
      }),
      ...pull("acme/shop", 12, {
        title: "Remove the limit",
        body: "One tenant can then stop the service, so we drop this. See https://github.com/acme/private/pull/1.",
        files: modified(LIMITS),
        updatedAt: "2026-06-01T00:00:00Z",
      }),
      ...pull("acme/shop", 15, {
        title: "Move all packages",
        files: modified(
          ...Array.from({ length: 8 }, (_, i) => `packages/p${i}/index.ts`),
        ),
        mergedAt: "2026-07-02T00:00:00Z",
      }),
      ...pull("acme/shop", 13, {
        title: "Change a tool that later moves out",
        files: modified("tools/a.ts"),
        mergedAt: "2026-06-20T00:00:00Z",
      }),
      ...pull("acme/shop", 16, {
        title: "Move the tools",
        files: [
          { path: "libs/a.ts", status: "renamed", previousPath: "tools/a.ts" },
          { path: "tools/c.ts", status: "renamed", previousPath: "tools/b.ts" },
        ],
        mergedAt: "2026-07-03T00:00:00Z",
      }),
      ...pull("acme/shop", 17, {
        title: "Move the long paths",
        body: "Long words. ".repeat(100),
        files: Array.from({ length: 5 }, (_, i) => ({
          path: `long/${i}/${quotes}/a.ts`,
          status: "renamed" as const,
          previousPath: `long/${i}/${quotes}/b.ts`,
        })),
        mergedAt: "2026-07-04T00:00:00Z",
      }),
      ...pull("acme/shop", 19, {
        title: "Rename a file with a path that no page can show",
        body: "A reason.",
        files: [
          {
            path: `control/${"\u0001".repeat(1_000)}`,
            status: "renamed",
            previousPath: `control/${"\u0002".repeat(1_000)}`,
          },
        ],
        mergedAt: "2026-07-05T00:00:00Z",
      }),
      ...pull("acme/shop", 18, {
        title: "Read the limit from the plan",
        body: "It takes over from #12, which we dropped.",
        state: "open",
        files: modified(LIMITS),
      }),
      ...pull("acme/web", 6, {
        title: "Generate the clients",
        files: modified(
          ...Array.from({ length: 2_000 }, (_, i) => `generated/${i}.ts`),
        ),
        mergedAt: "2026-02-03T00:00:00Z",
      }),
      ...pull("acme/web", 2, {
        title: "Start the web app",
        files: [{ path: "src/index.ts", status: "added" }],
        mergedAt: "2026-02-02T00:00:00Z",
      }),
      // The Workspace does not link this repository.
      ...pull("acme/private", 1, {
        title: "A pull request that no one may see",
        body: "The same as https://github.com/acme/shop/pull/10.",
        files: modified(LIMITS, "src/private.ts"),
        mergedAt: "2026-08-01T00:00:00Z",
      }),
      [issue.path]: issue.content,
      "slack/C0LIMITS/1767225600-000100.md":
        "---\nsource: slack\ntype: thread\nchannelId: C0LIMITS\nthreadTs: '1767225600.000100'\ntitle: The limit for large customers\n---\n# The limit for large customers\n\nWe agreed on 500: https://github.com/acme/shop/pull/10\n",
    })
    // Another org links a repository with the same name.
    await projectedWorkspace(other, "shop", ["acme/shop"], {
      ...pull("acme/shop", 99, {
        title: "The pull request of another org",
        files: modified(LIMITS, "src/other-org.ts"),
        mergedAt: "2026-08-02T00:00:00Z",
      }),
    })
    client = await connectToolClient(seed, fileHistoryTool)
  }, 240_000)

  afterAll(async () => {
    await client?.close()
    model.close()
    await store?.close()
    for (const org of seeds) {
      // The cleanup of an org closes the database.
      if (process.env.DATABASE_URL) initDb(process.env.DATABASE_URL)
      await withOrgDbContext(org.orgId, async (db) => {
        await db
          .delete(workspaceSources)
          .where(eq(workspaceSources.orgId, org.orgId))
        await db.delete(workspaces).where(eq(workspaces.orgId, org.orgId))
      })
      await cleanupSeededOrg(org)
    }
    await clickHouse?.stop()
    vi.unstubAllEnvs()
  })

  it("gives the merged, open and dropped pull requests of a file, newest first, and follows its rename", async () => {
    const result = await history({ path: LIMITS })
    expect(result.repository).toBe("acme/shop")
    expect(
      result.pullRequests.map(({ ref, state, date }) => [ref, state, date]),
    ).toEqual([
      // The sync writes no open pull request, but a file can state one.
      [refOf("acme/shop", 18), "open", "2026-09-01T00:00:00.000Z"],
      [
        refOf("acme/shop", 4),
        "closed without a merge",
        "2026-06-15T00:00:00.000Z",
      ],
      [
        refOf("acme/shop", 12),
        "closed without a merge",
        "2026-06-01T00:00:00.000Z",
      ],
      [refOf("acme/shop", 10), "merged", "2026-05-01T00:00:00.000Z"],
      [refOf("acme/shop", 5), "merged", "2026-03-01T00:00:00.000Z"],
      [refOf("acme/shop", 3), "merged", "2026-02-01T00:00:00.000Z"],
    ])
    expect(result.pullRequests[4]?.files).toEqual([
      { path: LIMITS, status: "renamed", previousPath: "src/old-limits.ts" },
    ])
    expect(result.pullRequests[5]?.files).toEqual([
      { path: "src/old-limits.ts", status: "added" },
    ])
    expect(result.noHistory).toBeUndefined()
    expect(result.incomplete).toBeUndefined()
  })

  it("finds a rename by the old path and by the folder that the file left", async () => {
    const old = await history({ path: "src/old-limits.ts" })
    expect(old.pullRequests.map(({ ref }) => ref)).toEqual(
      [4, 9, 8, 5, 3].map((number) => refOf("acme/shop", number)),
    )
    expect(old.pullRequests[3]?.files).toEqual([
      { path: LIMITS, status: "renamed", previousPath: "src/old-limits.ts" },
    ])
    // Each file comes one time, also when both of its paths are in the folder.
    const [move, ...others] = (await history({ path: "tools" })).pullRequests
    // The changes of tools/a.ts from before it left the folder.
    expect(others.map(({ ref }) => ref)).toEqual([refOf("acme/shop", 13)])
    expect(move).not.toHaveProperty("moreFiles")
    expect(move?.files).toEqual([
      { path: "libs/a.ts", status: "renamed", previousPath: "tools/a.ts" },
      { path: "tools/c.ts", status: "renamed", previousPath: "tools/b.ts" },
    ])
  })

  it("says that a folder does not show the changes of a file from before it moved in", async () => {
    const into = await history({ path: "libs" })
    expect(into.pullRequests.map(({ ref }) => ref)).toEqual([
      refOf("acme/shop", 16),
    ])
    expect(into.incomplete).toContain("moved into the folder")
    // A move out of a folder, or inside it, hides nothing.
    expect(await history({ path: "tools" })).not.toHaveProperty("incomplete")
  })

  it("says when a file list of the repository stops at the limit of the mirror", async () => {
    const web = await history({ path: "acme/web:src/index.ts" })
    expect(web.pullRequests.map(({ ref }) => ref)).toEqual([
      refOf("acme/web", 2),
    ])
    expect(web.incomplete).toContain("2,000 files")
    const generated = await history({ path: "generated" })
    expect(generated.pullRequests[0]?.moreFiles).toBe(1_995)
    expect(generated.incomplete).toBe(web.incomplete)
  })

  it("gives the reason of a change from its description, and its linked issue and chat", async () => {
    const { pullRequests } = await history({ path: LIMITS })
    const raise = pullRequests.find(({ ref }) => ref.includes("/10--"))
    expect(raise?.title).toBe("Raise the request limit")
    expect(raise?.passage).toBe(
      "## Why\n\nLarge customers send more than 100 requests, so the limit is 500 now.",
    )
    expect(raise?.linked).toEqual([
      {
        ref: "github/issues/acme/shop/7.md",
        title: "Large customers hit the request limit",
        relation: "closes",
      },
      {
        ref: "slack/C0LIMITS/1767225600-000100.md",
        title: "The limit for large customers",
        relation: "linked from",
        reason: "We agreed on 500: acme/shop#10",
      },
    ])
    // Pull request 12 links to acme/private, and acme/private links to 10.
    // A pull request of the same page has its exact state.
    const takesOver = {
      reason: "It takes over from #12, which we dropped.",
    }
    expect(
      pullRequests.find(({ ref }) => ref.includes("/12--"))?.linked,
    ).toEqual([
      {
        ref: refOf("acme/shop", 18),
        title: "Read the limit from the plan",
        relation: "linked from",
        state: "open",
        ...takesOver,
      },
    ])
    expect(
      pullRequests.find(({ ref }) => ref.includes("/18--"))?.linked,
    ).toEqual([
      {
        ref: refOf("acme/shop", 12),
        title: "Remove the limit",
        relation: "links to",
        state: "closed",
        ...takesOver,
      },
    ])
    // A pull request with no description has no passage.
    const rename = pullRequests.find(({ ref }) => ref.includes("/5--"))
    expect(rename).not.toHaveProperty("passage")
  })

  it("gives the pull requests of a folder, with at most 5 files of each", async () => {
    const { pullRequests } = await history({ path: "./packages/" })
    expect(pullRequests).toHaveLength(1)
    expect(pullRequests[0]?.files.map(({ path }) => path)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `packages/p${i}/index.ts`),
    )
    expect(pullRequests[0]?.moreFiles).toBe(3)
    // A path is not a prefix of a name.
    expect((await history({ path: "packages/p" })).pullRequests).toEqual([])
  })

  it("keeps the ref and the date of a pull request with long paths, and counts the files that it leaves out", async () => {
    const [move, ...others] = (await history({ path: "long" })).pullRequests
    expect(others).toEqual([])
    expect(move).toMatchObject({
      ref: refOf("acme/shop", 17),
      title: "Move the long paths",
      date: "2026-07-04T00:00:00.000Z",
    })
    expect(move?.files.length).toBeGreaterThan(0)
    expect(move?.files.length).toBeLessThan(5)
    expect((move?.files.length ?? 0) + (move?.moreFiles ?? 0)).toBe(5)
    // One path alone can be over the budget.
    const [control] = (await history({ path: "control" })).pullRequests
    expect(control).toMatchObject({
      ref: refOf("acme/shop", 19),
      state: "merged",
      date: "2026-07-05T00:00:00.000Z",
      files: [],
      moreFiles: 1,
    })
  })

  it("says in plain words that a file has no history", async () => {
    const result = await history({ path: "src/none.ts" })
    expect(result.pullRequests).toEqual([])
    expect(result.noHistory).toContain(
      'No pull request in ctxpipe changed "src/none.ts"',
    )
    expect(errorOf(await call({ path: "./" })).code).toBe("invalid_ref")
  })

  it("asks for the repository when two of them have the path", async () => {
    const unclear = errorOf(await call({ path: "src/index.ts" }))
    expect(unclear.code).toBe("ambiguous_repository")
    expect(unclear.message).toContain("acme/shop, acme/web")
    for (const args of [
      { path: "src/index.ts", repository: "acme/web" },
      { path: "src/index.ts", repository: "https://github.com/acme/web.git" },
      { path: "src/index.ts", repository: "web" },
      { path: "acme/web:src/index.ts" },
    ]) {
      const result = await history(args)
      expect(result.repository).toBe("acme/web")
      expect(result.pullRequests.map(({ ref }) => ref)).toEqual([
        refOf("acme/web", 2),
      ])
    }
  })

  it("gives each pull request one time over the pages of a cursor", async () => {
    const refs: string[] = []
    let cursor: string | undefined
    do {
      const page = await history({
        path: LIMITS,
        limit: 2,
        ...(cursor ? { cursor } : {}),
      })
      expect(page.pullRequests.length).toBeLessThanOrEqual(2)
      refs.push(...page.pullRequests.map(({ ref }) => ref))
      cursor = page.cursor
    } while (cursor)
    expect(refs).toEqual(
      [18, 4, 12, 10, 5, 3].map((number) => refOf("acme/shop", number)),
    )
  })

  it("shows nothing of a repository that the Workspace does not link", async () => {
    const hidden = await history({ path: "src/private.ts" })
    expect(hidden.pullRequests).toEqual([])
    for (const repository of ["acme/private", "acme/unknown"])
      expect(errorOf(await call({ path: LIMITS, repository })).code).toBe(
        "repository_not_found",
      )
  })

  it("shows nothing of a repository whose host and name are the path of a linked one", async () => {
    // Two hosts have acme/shop, so the handle of the one on GitHub has its
    // host, and it is also the path of the nested repository.
    await projectedWorkspace(
      other,
      "plain",
      ["https://git.example.test/acme/shop"],
      {},
    )
    const retained = pull("acme/shop", 98, {
      title: "A pull request of a repository that the Workspace left",
      files: modified(LIMITS),
      mergedAt: "2026-08-03T00:00:00Z",
    })
    await projectedWorkspace(
      other,
      "nested",
      ["https://git.example.test/github.com/acme/shop"],
      retained,
    )
    // The stored address of a source whose URL ends in `.git.git`.
    await projectedWorkspace(
      other,
      "suffix",
      ["https://github.com/acme/shop.git"],
      retained,
    )
    const otherClient = await connectToolClient(other, fileHistoryTool)
    try {
      for (const workspace of ["nested", "suffix"]) {
        const callOther = (args: Record<string, unknown>) =>
          callTool(otherClient, "file_history", {
            org: other.orgSlug,
            workspace,
            path: LIMITS,
            ...args,
          })
        const all = await callOther({})
        expect(all.isError, JSON.stringify(all.content)).toBeFalsy()
        expect(
          (all.structuredContent as History).pullRequests,
          workspace,
        ).toEqual([])
        expect(
          errorOf(
            await callOther({ repository: "https://github.com/acme/shop" }),
          ).code,
        ).toBe("repository_not_found")
      }
    } finally {
      await otherClient.close()
    }
  })

  it("shows nothing of another org", async () => {
    expect((await history({ path: "src/other-org.ts" })).pullRequests).toEqual(
      [],
    )
    expect(errorOf(await call({ org: other.orgSlug, path: LIMITS })).code).toBe(
      "org_not_found",
    )
  })

  it("names the branch of the plane that answers, during a rename of the default branch", async () => {
    const workspaceId = await projectedWorkspace(
      seed,
      "renamed",
      ["acme/shop"],
      {},
    )
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(workspaces)
        .set({
          activeRevision: sql`jsonb_set(${workspaces.activeRevision}, '{defaultBranch}', '"trunk"')`,
        })
        .where(eq(workspaces.id, workspaceId)),
    )
    const { served } = await history({ workspace: "renamed", path: LIMITS })
    expect(served.branch).toBe("main")
  })

  it("says that the history is still building on a plane of an earlier projection code", async () => {
    const workspaceId = await projectedWorkspace(
      seed,
      "old-plane",
      ["acme/shop"],
      {},
    )
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(knowledgeBranchHeads)
        .set({ projectionVersion: JSON.stringify([17, "model", 1024, ""]) })
        .where(eq(knowledgeBranchHeads.workspaceId, workspaceId)),
    )
    const error = errorOf(await call({ workspace: "old-plane", path: LIMITS }))
    expect(error).toMatchObject({
      code: "workspace_not_ready",
      message: expect.stringContaining("still building"),
    })
  })
})
