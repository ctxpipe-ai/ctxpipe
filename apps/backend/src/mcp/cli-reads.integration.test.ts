import { runCli } from "ctxpipe/cli"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { recordSpans } from "../../test/spans.js"
import type { AppEnv } from "../app/env.js"
import { withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"
import { repositoryCheckouts } from "../db/schema/repository_checkouts.js"
import { workspaces } from "../db/schema/workspaces.js"
import { projectKnowledgePlane } from "../knowledge-plane/writer.js"
import { createKnowledgeStore } from "../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../knowledge-store/migrate.js"
import { generateObjectId } from "../lib/id.js"
import { createLogger, withLogger } from "../observability/logger.js"
import { renderGithubPullRequest } from "../services/github/pull-request-mirror/converter.js"
import { startClickHouse, userUrl } from "../test/clickhouse.js"
import { shopIssue } from "../test/github-issue.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../test/hono-test-logger.js"
import { Remote } from "../test/knowledge-remote.js"
import {
  embeddingModelServer,
  seedServedWorkspace,
} from "../test/knowledge-search-fixture.js"
import { insertLinkedRepositoryRows } from "../test/workspace-links-fixture.js"

/*
 * The read commands of the CLI (packages/cli) against the real backend app:
 * API key auth, Postgres, a Git remote and ClickHouse. The test fails when a
 * tool changes so that the CLI no longer prints an expected value. msw gives
 * the requests for the origin to the app, and answers for codesearch and the
 * model provider.
 */

const origin = "https://ctx.example.test"
const repositoryId = generateObjectId("repo")
const spans = recordSpans()
let app: { fetch: (request: Request) => Response | Promise<Response> }
let seed: SeededOrg
let zoektRepoId: number
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>
let remote: Remote

const checkoutFile = (path: string) =>
  `/cache/${seed.orgId}/${repositoryId}/checkouts/default/${path}`
const server = embeddingModelServer()
server.use(
  http.all(`${origin}/*`, ({ request }) => app.fetch(request)),
  // The relevance model: each candidate is relevant, and no two disagree.
  http.post(
    "https://search-model.test/alpha/decisions",
    async ({ request }) => {
      const { questions } = (await request.json()) as { questions: object }
      return HttpResponse.json({
        usage: { cost: 0.001 },
        answers: Object.fromEntries(
          Object.keys(questions).map((key) => [
            key,
            {
              type: "noul",
              noul: /^(answers|explore)\./.test(key) ? 0.9 : 0.1,
            },
          ]),
        ),
      })
    },
  ),
  http.post("http://codesearch.test/search", () =>
    HttpResponse.json({
      Result: {
        Files: [
          {
            FileName: "src/limits.ts",
            RepositoryID: zoektRepoId,
            Language: "TypeScript",
            LineMatches: [
              {
                LineNumber: 3,
                Line: Buffer.from("export const limit = 500").toString(
                  "base64",
                ),
              },
            ],
          },
        ],
      },
    }),
  ),
  http.post("http://codesearch.test/:repository/graph", () =>
    HttpResponse.json({
      ok: true,
      results: [
        {
          caller: "checkout",
          caller_symbol: "checkout().",
          called: "limit",
          called_symbol: "limit.",
          caller_file_path: checkoutFile("src/checkout.ts"),
          call_file_path: checkoutFile("src/checkout.ts"),
          called_file_path: checkoutFile("src/limits.ts"),
          call_range: {
            start_line: 9,
            end_line: 9,
            start_character: 0,
            end_character: 5,
          },
        },
      ],
    }),
  ),
)

const issue = shopIssue({
  number: 7,
  title: "Large customers hit the request limit",
  body: "The limit of 100 is too low.",
  closed: {
    at: "2026-05-02T00:00:00Z",
    by: ["https://github.com/acme/shop/pull/10"],
  },
})
const pull = renderGithubPullRequest({
  id: 10,
  number: 10,
  repository: "acme/shop",
  url: "https://github.com/acme/shop/pull/10",
  title: "Raise the request limit",
  body: "Large customers send more than 100 requests, so the limit is 500 now.",
  state: "closed",
  merged: true,
  draft: false,
  author: { login: "dev", type: "human" },
  base: { ref: "main", sha: "a".repeat(40) },
  head: { ref: "change", sha: "b".repeat(40) },
  reviewDecision: null,
  labels: [],
  requestedReviewers: [],
  createdAt: "2026-04-01T00:00:00Z",
  updatedAt: "2026-05-01T00:00:00Z",
  mergedAt: "2026-05-01T00:00:00Z",
  files: [{ path: "src/limits.ts", status: "modified" }],
  reviews: [],
  comments: [],
  requiredChecks: [],
})

/**
 * Runs one command and gives what a script sees. The app logs to the same
 * console, and the error of the CLI is the last line.
 */
async function run(...args: string[]) {
  const out = vi.spyOn(console, "log").mockImplementation(() => undefined)
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    await runCli([...args, "--base-url", origin])
    return {
      stdout: out.mock.calls.flat().join("\n"),
      stderr: String(err.mock.calls.at(-1)?.[0] ?? ""),
      exitCode: process.exitCode ?? 0,
    }
  } finally {
    out.mockRestore()
    err.mockRestore()
    process.exitCode = undefined
  }
}
const scope = () => ["--org", seed.orgSlug, "--workspace", "shop"]

describe("the read commands of the CLI (real backend app)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    vi.stubEnv("AUTH_BASE_URL", origin)
    vi.stubEnv("CODESEARCH_URL", "http://codesearch.test")
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://search-model.test/v1")
    server.listen({ onUnhandledFrame: "bypass" })
    clickHouse = await startClickHouse()
    const url = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(url, {
      reader: "reader-test",
      writer: "writer-test",
    })
    vi.stubEnv("CLICKHOUSE_URL", userUrl(url, "ctxpipe_reader", "reader-test"))
    seed = await seedOrg()
    vi.stubEnv("CTXPIPE_API_KEY", seed.orgApiKey)

    remote = await Remote.create()
    const store = createKnowledgeStore(
      userUrl(url, "ctxpipe_writer", "writer-test"),
    )
    try {
      const tip = await remote.commit({
        "README.md": "# Workspace\n",
        [issue.path]: issue.content,
        [pull.path]: pull.content,
      })
      const { workspaceId, revision } = await seedServedWorkspace({
        seed,
        slug: "shop",
        sha: tip,
      })
      await withOrgDbContext(seed.orgId, async (db) => {
        // `read` and `ls` read the Git repository of the Workspace.
        await db
          .update(workspaces)
          .set({
            activeRevision: {
              ...revision,
              remote: { url: remote.directory, connectionId: null },
            },
            workspaceRepositoryUrl: remote.directory,
          })
          .where(eq(workspaces.id, workspaceId))
        await insertLinkedRepositoryRows(db, [
          {
            orgId: seed.orgId,
            workspaceId,
            gitUrl: "https://github.com/acme/shop",
          },
        ])
        await db.insert(repositories).values({
          id: repositoryId,
          orgId: seed.orgId,
          name: "acme/shop",
          gitUrl: "https://github.com/acme/shop.git",
        })
        const [checkout] = await db
          .insert(repositoryCheckouts)
          .values({
            id: generateObjectId("checkout"),
            orgId: seed.orgId,
            repositoryId,
            checkoutKey: "default",
            ref: "main",
            commitSha: "c".repeat(40),
          })
          .returning({ zoektRepoId: repositoryCheckouts.zoektRepoId })
        if (!checkout) throw new Error("No checkout")
        zoektRepoId = checkout.zoektRepoId
      })
      await withLogger(createLogger({}), () =>
        projectKnowledgePlane({
          orgId: seed.orgId,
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
      await store.close()
    }

    const { createApp } = await import("../app/app.js")
    const outer = new Hono<AppEnv>()
    outer.use(contextStorage())
    outer.use(withTestRequestLogger)
    outer.route("/", createApp())
    app = outer
  }, 240_000)

  afterAll(async () => {
    server.close()
    if (seed) {
      await withOrgDbContext(seed.orgId, async (db) => {
        await db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId))
        await db.delete(repositories).where(eq(repositories.orgId, seed.orgId))
      })
      await cleanupSeededOrg(seed)
    }
    await clickHouse?.stop()
    await remote?.remove()
    vi.unstubAllEnvs()
  })

  it.each([
    ["workspaces", [], ["shop", "ready", "Fixture shop"]],
    [
      "search",
      ["Why did the request limit change?"],
      [
        pull.path,
        "Raise the request limit",
        "Large customers send more than 100 requests, so the limit is 500 now.",
        issue.path,
        "The limit of 100 is too low.",
      ],
    ],
    [
      "read",
      [pull.path, issue.path],
      [
        "Large customers send more than 100 requests, so the limit is 500 now.",
        "The limit of 100 is too low.",
        `closes  ${issue.path}`,
      ],
    ],
    ["follow", [issue.path], [pull.path, "Raise the request limit"]],
    [
      "history",
      ["src/limits.ts"],
      [
        `${pull.path}  Raise the request limit  merged  2026-05-01`,
        "Large customers send more than 100 requests",
        "modified  src/limits.ts",
      ],
    ],
    [
      "code",
      ["limit"],
      ["acme/shop:src/limits.ts", "3  export const limit = 500"],
    ],
    [
      "symbol",
      ["limit", "--relation", "callers"],
      ["acme/shop:src/checkout.ts", "10  checkout"],
    ],
    ["ls", ["github", "--depth", "5"], [pull.path, "file"]],
  ])("%s prints what the tool gives", async (command, args, parts) => {
    const where = command === "workspaces" ? ["--org", seed.orgSlug] : scope()
    const shown = await run(command, ...args, ...where)
    expect(shown.stderr).toBe("")
    expect(shown.exitCode).toBe(0)
    for (const part of parts) expect(shown.stdout).toContain(part)

    const json = await run(command, ...args, ...where, "--json")
    expect(json.exitCode).toBe(0)
    expect(JSON.parse(json.stdout)).toBeTypeOf("object")
  })

  it("counts as the client ctxpipe-cli on the span of the tool, with no key in it", async () => {
    await run("ls", ...scope())
    const attributes = spans.spanNamed("mcp.tool list_files")?.attributes
    expect(attributes?.["ctxpipe.mcp.client.name"]).toBe("ctxpipe-cli")
    expect(JSON.stringify(attributes)).not.toContain(seed.orgApiKey)
  })

  it("exits with 1 and the error of the server when a script names no such Workspace", async () => {
    const result = await run(
      "search",
      "limit",
      "--org",
      seed.orgSlug,
      "--workspace",
      "missing",
      "--json",
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "workspace_not_found", retryable: false },
    })
  })

  it("exits with 1 for a key that does not exist", async () => {
    vi.stubEnv("CTXPIPE_API_KEY", "not-a-real-key")
    const result = await run("workspaces", "--json")
    vi.stubEnv("CTXPIPE_API_KEY", seed.orgApiKey)
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "http_401" },
    })
  })
})
