import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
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

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { knowledgeBranchHeads } from "../../db/schema/knowledge_state.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { documentChunks } from "../../domain/workspaces/knowledge-chunks.js"
import { parseKnowledgeFile } from "../../knowledge-plane/parse-file.js"
import { knowledgeRows } from "../../knowledge-plane/rows.js"
import { createKnowledgeStore } from "../../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../../knowledge-store/migrate.js"
import { registerMcpRoutes } from "../../routes/mcp.js"
import { startClickHouse, userUrl } from "../../test/clickhouse.js"
import { withTestRequestLogger } from "../../test/hono-test-logger.js"
import {
  writePlaneDocuments,
  servePlaneHead,
} from "../../test/knowledge-plane.js"
import {
  embeddingModelServer,
  embedText,
  seedKnowledgeWorkspace,
  seedServedWorkspace,
} from "../../test/knowledge-search-fixture.js"
import { searchKnowledgeTool } from "./search-knowledge.js"

/*
 * `search_knowledge` through the MCP client on the knowledge plane: real
 * Postgres and ClickHouse, msw for the embedding model and for Jev. Jev does
 * not answer, so each page has the hits in the search order of the plane.
 */

const modelServer = embeddingModelServer()
modelServer.use(
  http.post("https://search-model.test/alpha/decisions", () =>
    HttpResponse.json({ error: "down" }, { status: 503 }),
  ),
)
const sha = "a".repeat(40)
let seed: SeededOrg
let client: Client
let workspaceId: string
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>
/** The admin URL of the knowledge database, for test writes. */
let knowledgeUrl: string

type PlaneUnit = {
  path: string
  title: string
  kind?: string
  updatedAt: string
  body: string
  claims?: Array<{
    to: string
    predicate: string
    /** The close time of a closing link (CTX-1516). */
    validFrom?: string
    source?: string
  }>
}

/** Write `units` to the knowledge plane as documents of one Workspace. */
async function seedPlaneUnits(id: string, units: PlaneUnit[]) {
  const key = (path: string) => servingIdForKnowledgePath(id, path)
  const writer = createKnowledgeStore(knowledgeUrl)
  try {
    await writePlaneDocuments(
      writer,
      { orgId: seed.orgId, workspaceId: id },
      units.map((unit) => {
        const observedAt = new Date(unit.updatedAt)
        return {
          document: {
            docKey: key(unit.path),
            kind: unit.kind ?? "",
            title: unit.title,
            path: unit.path,
            sourceType: "docs",
            source: "",
            summary: unit.title,
            mime: "",
            updatedAt: observedAt,
            observedAt,
          },
          // The chunker of the projection.
          chunks: documentChunks(unit).map((chunk) => ({
            ...chunk,
            embedding: embedText(chunk.text),
          })),
          relations: (unit.claims ?? []).map((claim) => ({
            srcChunk: 0,
            predicate: claim.predicate,
            dstDoc: key(claim.to),
            confidence: 1,
            validFrom: claim.validFrom ? new Date(claim.validFrom) : null,
            validTo: null,
            source: claim.source ?? "",
            altText: "",
            observedAt,
          })),
        }
      }),
    )
  } finally {
    await writer.close()
  }
}

/** Write files to the knowledge plane with the rows of the projection. */
async function seedPlaneFiles(id: string, files: Record<string, string>) {
  const writer = createKnowledgeStore(knowledgeUrl)
  const observedAt = new Date("2026-01-01T00:00:00Z")
  try {
    await writePlaneDocuments(
      writer,
      { orgId: seed.orgId, workspaceId: id },
      Object.entries(files).map(([path, content]) => {
        const parsed = parseKnowledgeFile({
          workspaceId: id,
          blobPath: () => null,
          path,
          content,
          sourceRepositories: new Map(),
        })
        if (parsed.kind !== "unit") throw new Error(`${path} is no unit`)
        const { chunks, ...rows } = knowledgeRows({
          workspaceId: id,
          unit: parsed.unit,
          references: parsed.references,
          observedAt,
        })
        return {
          ...rows,
          chunks: chunks.map((chunk) => ({
            ...chunk,
            embedding: embedText(chunk.text),
          })),
        }
      }),
    )
  } finally {
    await writer.close()
  }
}

/** The mirror file of a GitHub item of `repository`, by its path. */
const githubItem = (
  repository: string,
  number: number,
  title: string,
  body = "",
  pull?: { merged: boolean },
): Record<string, string> => ({
  [`github/${pull ? "pulls" : "issues"}/${repository}/${number}${pull ? `--${number}` : ""}.md`]: `---
source: github
type: ${pull ? "pull_request" : "issue"}
kind: ${pull ? "PullRequest" : "Issue"}
title: ${title}
repository: ${repository}
url: https://github.com/${repository}/${pull ? "pull" : "issues"}/${number}
${pull ? `merged: ${pull.merged}\n` : ""}---
# ${title}

${body}
`,
})

/** Mark a Workspace ready on the plane: a run applied `tip` in full. */
async function markReady(id: string, tip = sha) {
  await servePlaneHead({ orgId: seed.orgId, workspaceId: id, tip })
}

/** A Workspace of `slug` that the plane serves, with `units`. */
async function seedPlaneWorkspace(slug: string, units: PlaneUnit[]) {
  const { workspaceId: id } = await seedServedWorkspace({ seed, slug, sha })
  await seedPlaneUnits(id, units)
  await markReady(id)
  return id
}

async function call(
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  return (await client.callTool({
    name: "search_knowledge",
    arguments: {
      org: seed.orgSlug,
      query: "handbook",
      workspace: "handbook",
      ...args,
    },
  })) as CallToolResult
}

describe("search_knowledge through the MCP client", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    // A gateway in front of OpenRouter: the route of hosted.
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://search-model.test/v1")
    modelServer.listen({ onUnhandledFrame: "bypass" })
    clickHouse = await startClickHouse()
    knowledgeUrl = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(knowledgeUrl, {
      reader: "reader-test",
      writer: "writer-test",
    })
    // The backend reads as the reader user, with SELECT only.
    vi.stubEnv(
      "CLICKHOUSE_URL",
      userUrl(knowledgeUrl, "ctxpipe_reader", "reader-test"),
    )
    seed = await seedOrg()
    const app = new Hono<AppEnv>()
    app.use(contextStorage())
    app.use(withTestRequestLogger)
    app.use(evlog())
    app.use("*", async (c, next) => {
      c.set("env", parseEnv(process.env))
      c.set("user", null)
      c.set("session", null)
      c.set("oauthReferenceId", null)
      c.set("oauthClientId", null)
      c.set("orgApiKey", null)
      c.set("personalApiKeyId", null)
      c.set("orgSlug", null)
      c.set("orgId", null)
      await next()
    })
    registerMcpRoutes(app, {
      registerTools: (server) => searchKnowledgeTool.register(server),
    })
    client = new Client({ name: "knowledge-contract", version: "1.0.0" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (url, init) => app.request(String(url), init),
        requestInit: { headers: { "x-api-key": seed.orgApiKey } },
      }),
    )
    await client.listTools()
  }, 240_000)
  beforeEach(async () => {
    await withOrgDbContext(seed.orgId, (db) =>
      db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId)),
    )
    workspaceId = await seedPlaneWorkspace("handbook", [
      {
        path: "runbooks/gateway.md",
        title: "Gateway handbook",
        kind: "Runbook",
        updatedAt: "2026-01-10T00:00:00Z",
        body: "# Gateway handbook\n\nRestart the gateway during downtime.",
      },
    ])
    await seedPlaneWorkspace("decisions", [
      {
        path: "linear/task.md",
        title: "Handbook decision",
        kind: "Decision",
        updatedAt: "2025-01-01T00:00:00Z",
        body: "# Handbook decision\n\nThe handbook describes the old gateway.",
      },
    ])
  })
  afterAll(async () => {
    await client?.close()
    if (seed) {
      await withOrgDbContext(seed.orgId, (db) =>
        db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId)),
      )
      await cleanupSeededOrg(seed)
    }
    await clickHouse?.stop()
    modelServer.close()
    vi.unstubAllEnvs()
  })
  it("returns the passage with a file ref, the served revision once, and when to use read_file last", async () => {
    const result = await call({ workspace: "handbook" })
    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toEqual({
      served: { workspace: "handbook", branch: "main", sha },
      hits: [
        {
          ref: "runbooks/gateway.md",
          title: "Gateway handbook",
          kind: "Runbook",
          createdAt: null,
          updatedAt: "2026-01-10",
          lines: "1-3",
          // The section, with no second title line.
          text: "# Gateway handbook\n\nRestart the gateway during downtime.",
          score: expect.any(Number),
        },
      ],
      partial: true,
      partialReason: "judge_unavailable",
      next: "Cite the refs. Use read_file (workspace handbook) for the rest of a long unit or for a linked item.",
    })
    // It is also the last line of the TOON text.
    const [text] = result.content as Array<{ text: string }>
    expect(text?.text.trimEnd().split("\n").at(-1)).toContain(
      "Use read_file (workspace handbook) for the rest",
    )
    // A search of a named branch names the branch for read_file too.
    const onBranch = await call({ workspace: "handbook", branch: "main" })
    expect(onBranch.structuredContent?.next).toContain(
      "read_file (workspace handbook, branch main)",
    )
    // One search reads one Workspace: with two in the org, the call must
    // name one (ADR-051 section 12).
    const unnamed = await call({ workspace: undefined })
    expect(unnamed._meta?.["ai.ctxpipe/error"]).toMatchObject({
      code: "invalid_argument",
      message: expect.stringMatching(/needs workspace.*decisions.*handbook/s),
    })
  })

  it("defaults to 6 hits and allows at most 20", async () => {
    await seedPlaneUnits(
      workspaceId,
      Array.from({ length: 10 }, (_, index) => ({
        path: `limit/${index}.md`,
        title: `Handbook ${index}`,
        updatedAt: "2026-01-01T00:00:00Z",
        body: `# Handbook ${index}\n\nThe handbook page ${index}.`,
      })),
    )
    expect(
      (await call({ pathPrefix: "limit/" })).structuredContent?.hits,
    ).toHaveLength(6)
    expect(
      (await call({ pathPrefix: "limit/", limit: 20 })).structuredContent?.hits,
    ).toHaveLength(10)
    expect((await call({ limit: 21 })).isError).toBe(true)
  })

  it("lists up to 3 linked items of each hit: the closing pull request, then the links by the query (CTX-1907)", async () => {
    await seedPlaneUnits(workspaceId, [
      {
        path: "github/issues/acme/api/7.md",
        title: "Gateway crash on deploy",
        kind: "Issue",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Gateway crash on deploy\n\nThe gateway crashes.",
        claims: [
          {
            to: "github/pulls/acme/api/9.md",
            predicate: "LINKS_TO",
            validFrom: "2026-01-02T00:00:00Z",
            source: "git",
          },
          { to: "docs/unrelated.md", predicate: "LINKS_TO" },
          { to: "docs/gateway-crash.md", predicate: "LINKS_TO" },
          { to: "people/alice.md", predicate: "MENTIONS" },
          { to: "labels/bug.md", predicate: "HAS_LABEL" },
        ],
      },
      {
        path: "github/pulls/acme/api/9.md",
        title: "Fix the restart order",
        kind: "PullRequest",
        updatedAt: "2026-01-02T00:00:00Z",
        body: "# Fix the restart order",
      },
      {
        path: "docs/unrelated.md",
        title: "Office plants",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Office plants",
      },
      {
        path: "docs/gateway-crash.md",
        title: "Gateway crash design",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Gateway crash design",
      },
      {
        path: "chat/crash-thread.md",
        title: "A crash in chat",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# A crash in chat\n\nSee the issue.",
        claims: [{ to: "github/issues/acme/api/7.md", predicate: "LINKS_TO" }],
      },
      {
        path: "people/alice.md",
        title: "Alice",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Alice",
      },
      {
        path: "labels/bug.md",
        title: "bug",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# bug",
      },
      // A dated link from a unit that is not an issue closes nothing.
      {
        path: "docs/release-plan.md",
        title: "Release plan",
        kind: "Plan",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Release plan\n\nThe release waits for the restart fix.",
        claims: [
          {
            to: "github/pulls/acme/api/9.md",
            predicate: "LINKS_TO",
            validFrom: "2026-01-03T00:00:00Z",
            source: "git",
          },
        ],
      },
    ])
    const result = await call({
      query: "gateway crash",
      workspace: "handbook",
      pathPrefix: "github/issues/",
    })
    expect(result.isError).not.toBe(true)
    // The closing pull request first; then the links in both directions by
    // the share of the query words in their title. No mention, no label,
    // and never the text of an item.
    expect(result.structuredContent?.hits).toMatchObject([
      {
        ref: "github/issues/acme/api/7.md",
        linked: [
          {
            ref: "github/pulls/acme/api/9.md",
            title: "Fix the restart order",
            relation: "closed by",
          },
          {
            ref: "docs/gateway-crash.md",
            title: "Gateway crash design",
            relation: "links to",
          },
          {
            ref: "chat/crash-thread.md",
            title: "A crash in chat",
            relation: "linked from",
          },
        ],
      },
    ])
    // The pull request lists the issue that it closes.
    const pull = await call({
      query: "restart order",
      workspace: "handbook",
      pathPrefix: "github/pulls/",
    })
    expect(pull.structuredContent?.hits).toMatchObject([
      {
        ref: "github/pulls/acme/api/9.md",
        linked: [
          { ref: "github/issues/acme/api/7.md", relation: "closes" },
          { ref: "docs/release-plan.md", relation: "linked from" },
        ],
      },
    ])
    const plan = await call({
      query: "release plan",
      workspace: "handbook",
      pathPrefix: "docs/release-plan",
    })
    expect(plan.structuredContent?.hits).toMatchObject([
      {
        ref: "docs/release-plan.md",
        linked: [{ ref: "github/pulls/acme/api/9.md", relation: "links to" }],
      },
    ])
  })

  /** The linked items of the hit `ref` of a search in its folder. */
  async function linkedOf(ref: string, query: string) {
    const result = await call({ query, pathPrefix: ref })
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    const [hit] = result.structuredContent?.hits as Array<{
      linked?: Array<{ ref: string; reason?: string; state?: string }>
    }>
    return new Map(hit?.linked?.map((item) => [item.ref, item]))
  }

  it("gives the sentence that makes each link, from the record that states it, and the state of a pull request", async () => {
    await seedPlaneFiles(workspaceId, {
      ...githubItem(
        "acme/api",
        21,
        "Show pronouns in the autocomplete",
        // The first mention is a bare list item, and the last one is in
        // another chunk.
        `- #31

## Comments

### 2026-01-02T00:00:00Z · dev

Hello. Your first pull request [#31](https://github.com/acme/api/pull/31) is still **open**. Please finish it before you claim this issue. Thanks!

### 2026-01-03T00:00:00Z · dev

Fixes #32.`,
      ),
      ...githubItem("acme/api", 31, "Avatar placeholder", "", { merged: true }),
      ...githubItem("acme/api", 32, "Pronouns, first attempt", "", {
        merged: false,
      }),
      ...githubItem("acme/api", 41, "Add the field"),
      // `#41` of another repository is another item, and a name has no case.
      ...githubItem(
        "acme/web",
        5,
        "Badge",
        "The text of #41 is the longest text here, and it is about an item of this repository only.\n\nThe badge needs the field of Acme/API#41 first.",
      ),
      "docs/plan.md":
        "# Plan\n\nWe build the [field](../github/issues/acme/api/41.md) in the first week of March.\n",
      "docs/index.md":
        "# Index\n\n- [Add the field](../github/issues/acme/api/41.md)\n",
    })
    const stated = await linkedOf(
      "github/issues/acme/api/21.md",
      "pronouns autocomplete",
    )
    // The mention that says the most, with the next sentence and with no
    // Markdown marks.
    expect(stated.get("github/pulls/acme/api/31--31.md")).toEqual({
      ref: "github/pulls/acme/api/31--31.md",
      title: "Avatar placeholder",
      relation: "links to",
      state: "merged",
      reason:
        "Your first pull request #31 is still open. Please finish it before you claim this issue.",
    })
    // A bare reference gives no reason.
    expect(stated.get("github/pulls/acme/api/32--32.md")).toEqual({
      ref: "github/pulls/acme/api/32--32.md",
      title: "Pronouns, first attempt",
      relation: "links to",
      state: "not merged",
    })
    // The other record states a link to this one.
    const backlinks = await linkedOf("github/issues/acme/api/41.md", "field")
    expect(backlinks.get("github/issues/acme/web/5.md")).toEqual({
      ref: "github/issues/acme/web/5.md",
      title: "Badge",
      relation: "linked from",
      reason: "The badge needs the field of Acme/API#41 first.",
    })
    expect(backlinks.get("docs/plan.md")?.reason).toBe(
      "We build the field in the first week of March.",
    )
    // The title of the item is no reason.
    expect(backlinks.get("docs/index.md")).toBeDefined()
    expect(backlinks.get("docs/index.md")).not.toHaveProperty("reason")
  })

  const page = "0123456789abcdef0123456789abcdef"
  const linear = (identifier: string) =>
    `---\nsource: linear\ntype: issue\nkind: Issue\nidentifier: ${identifier}\nurl: https://linear.app/acme/issue/${identifier}/target\n---\n# Target\n`
  const thread =
    "slack/channels/eng--C0123ABCD/threads/2026/01/1767225600.000100/thread.md"
  it.each<[string, Record<string, string>, string, string | undefined]>([
    [
      "a Linear identifier",
      { "linear/issues/eng-45--issue-4.md": linear("ENG-45") },
      "The limit waits for ENG-45.",
      "The limit waits for ENG-45.",
    ],
    [
      "a Linear URL, not of another Linear workspace",
      { "linear/issues/eng-46--issue-5.md": linear("ENG-46") },
      "Another team has a much longer text about https://linear.app/other/issue/ENG-46/x here.\n\nThe limit waits for https://linear.app/acme/issue/ENG-46/target",
      "The limit waits for linear.app",
    ],
    [
      "a Slack permalink",
      { [thread]: "# Target\n" },
      "The limit waits for [the thread](https://acme.slack.com/archives/C0123ABCD/p1767225600000100)",
      "The limit waits for the thread",
    ],
    [
      "a Slack permalink of a reply",
      { [thread]: "# Target\n" },
      "The limit waits for [this reply](https://acme.slack.com/archives/C0123ABCD/p1767225999000200?thread_ts=1767225600.000100&cid=C0123ABCD)",
      "The limit waits for this reply",
    ],
    [
      "a Confluence URL",
      { "confluence/ENG/design--42.md": "# Target\n" },
      "The limit waits for https://acme.atlassian.net/wiki/spaces/ENG/pages/42/Design.",
      "The limit waits for acme.atlassian.net.",
    ],
    [
      "a Notion URL",
      {
        [`notion/pages/plan--${page}/index.md`]: `---\nsource: notion\nnotion_id: ${page}\n---\n# Target\n`,
      },
      `The limit waits for [the plan](https://www.notion.so/acme/Plan-${page})`,
      "The limit waits for the plan",
    ],
    [
      "a short sentence",
      githubItem("acme/api", 42, "Target"),
      "Depends on acme/api#42.",
      "Depends on acme/api#42.",
    ],
    [
      "a reference in wrapped text, not in code and not in the label of another link",
      githubItem("acme/api", 42, "Target"),
      "The command `deploy acme/api#42 --force --region everywhere` is a long text in code.\n\nSee the long story of [acme/api#42 and all its friends](https://example.com) there.\n\nThe new limit of the gateway waits for the change of the\nfield in acme/api#42.",
      "The new limit of the gateway waits for the change of the field in acme/api#42.",
    ],
    [
      "a list of references: none",
      { "linear/issues/eng-45--issue-4.md": linear("ENG-45") },
      "Related: ENG-45, ENG-46, https://example.com/a/long/path\n\nSee https://linear.app/acme/issue/ENG-45/target",
      undefined,
    ],
    [
      "an item after 25 chunks that name another one",
      githubItem("acme/api", 31, "Target"),
      `${Array.from({ length: 25 }, (_, i) => `## Part ${i}\n\nThis is about acme/api#310.`).join("\n\n")}\n\n## End\n\nThe limit waits for acme/api#31.`,
      "The limit waits for acme/api#31.",
    ],
    [
      "an item after 25 chunks with its number in a path",
      githubItem("acme/api", 31, "Target"),
      `${Array.from({ length: 25 }, (_, i) => `## Part ${i}\n\nThis is a path: builds/31.`).join("\n\n")}\n\n## End\n\nThe limit waits for acme/api#31.`,
      "The limit waits for acme/api#31.",
    ],
    [
      "an item after 25 chunks that name its number in another repository",
      githubItem("acme/api", 31, "Target"),
      `${Array.from({ length: 25 }, (_, i) => `## Part ${i}\n\nThis is about acme/web#31, my-acme/api#31 and https://github.com/acme/web/pull/31.`).join("\n\n")}\n\n## List\n\n- acme/api#31\n\n## End\n\nThe limit waits for https://github.com/acme/api/issues/31.`,
      "The limit waits for acme/api#31.",
    ],
    [
      "a text under a heading of 20,000 characters: none",
      githubItem("acme/api", 31, "Target"),
      `## ${"long ".repeat(4_000)}\n\nThe limit waits for acme/api#31.`,
      undefined,
    ],
  ])("finds the reason for %s", async (_, target, body, reason) => {
    await seedPlaneFiles(workspaceId, {
      ...target,
      "docs/source.md": `# Source\n\n${body}\n`,
    })
    const [path = ""] = Object.keys(target)
    const item = (await linkedOf("docs/source.md", "limit")).get(path)
    expect(item).toBeDefined()
    expect(item?.reason).toBe(reason)
  })

  it("finds the reason in the name of a chat topic that names the item", async () => {
    const source = githubItem(
      "acme/api",
      40,
      "Source",
      "The limit of a tracker is in [Bug #31](https://bugs.example.com/show_bug.cgi?id=31), a much longer text about other things.\n\nAs suggested at [#design > Filter #31 @ 💬][topic], the limit gets a name.\n\n[topic]: https://chat.example.com/#narrow/topic/Filter.20.2331\n",
    )
    await seedPlaneFiles(workspaceId, {
      ...githubItem("acme/api", 31, "Target"),
      ...source,
    })
    const [path = ""] = Object.keys(source)
    const item = (await linkedOf(path, "limit")).get(
      "github/issues/acme/api/31.md",
    )
    expect(item?.reason).toBe(
      "As suggested at #design > Filter #31 @ 💬, the limit gets a name.",
    )
  })

  it("reads hostile text in the time of a search", async () => {
    await seedPlaneFiles(workspaceId, {
      ...githubItem("acme/api", 31, "Target"),
      "docs/source.md": `# Source\n\n${[
        "[](",
        "<!--",
        "![",
        "**a*",
        "<a ",
        "`",
        ">",
        "- ",
      ]
        .flatMap((part) =>
          Array.from(
            { length: 5 },
            (_, i) =>
              `## Part ${i}\n\n${i % 2 ? "limit acme/api#31 " : ""}${part.repeat(1_900 / part.length)} limit acme/api#31`,
          ),
        )
        .join("\n\n")}\n`,
    })
    expect(
      (await linkedOf("docs/source.md", "limit")).has(
        "github/issues/acme/api/31.md",
      ),
    ).toBe(true)
    const started = performance.now()
    await linkedOf("docs/source.md", "limit")
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("cuts a long reason to 200 characters around the reference, and never drops a hit for a reason", async () => {
    const words = (word: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${word}${i}`).join(" ")
    const numbers = Array.from({ length: 20 }, (_, index) => 100 + index)
    const pageOf = async (slug: string, before: string, after: string) => {
      const { workspaceId: id } = await seedServedWorkspace({ seed, slug, sha })
      await seedPlaneFiles(id, {
        ...Object.assign(
          {},
          ...numbers.map((number) =>
            githubItem(
              "acme/api",
              number,
              `Quota ${number}`,
              `quota limit ${words("text", 40)}`,
            ),
          ),
        ),
        // Each of these docs has one paragraph for each issue.
        ...Object.fromEntries(
          ["a", "b", "c"].map((name) => [
            `docs/${name}.md`,
            `# Doc ${name}\n\n${numbers.map((number) => `${before}acme/api#${number}${after}.`).join("\n\n")}\n`,
          ]),
        ),
      })
      await markReady(id)
      const result = await call({
        workspace: slug,
        query: "quota limit",
        limit: 10,
        pathPrefix: "github/issues/",
      })
      expect(JSON.stringify(result).length).toBeLessThan(24_000)
      return (
        result.structuredContent?.hits as Array<{
          ref: string
          text: string
          linked?: Array<{ reason?: string }>
        }>
      ).map(({ ref, text, linked = [] }) => ({
        number: /(\d+)\.md$/.exec(ref)?.[1],
        characters: text.length,
        links: linked.length,
        reasons: linked.flatMap(({ reason }) => reason ?? []),
      }))
    }
    const bare = await pageOf("bare", "", "")
    const long = await pageOf(
      "long",
      `${words("before", 40)} `,
      ` ${words("after", 40)}`,
    )
    // The page holds as many hits, texts and links as with no reason, and
    // the best hits get the reasons.
    expect(bare).toHaveLength(10)
    expect(long.map(({ characters, links }) => [characters, links])).toEqual(
      bare.map(({ characters, links }) => [characters, links]),
    )
    expect(bare.flatMap(({ reasons }) => reasons)).toEqual([])
    const [first] = long
    expect(first?.reasons).toHaveLength(3)
    for (const reason of first?.reasons ?? []) {
      expect(reason.length).toBeLessThanOrEqual(200)
      expect(reason).toMatch(
        new RegExp(`^…before.* acme/api#${first?.number} .*…$`),
      )
    }
    expect(long.at(-1)?.reasons).toEqual([])
  })

  /** The one hit of a search in the folder `long/`. */
  async function onlyHit(query: string, unit: Omit<PlaneUnit, "updatedAt">) {
    await seedPlaneUnits(workspaceId, [
      { updatedAt: "2026-01-01T00:00:00Z", ...unit },
    ])
    const hits = (await call({ query, pathPrefix: "long/" })).structuredContent
      ?.hits as Array<{ text: string; lines: string }>
    expect(hits).toHaveLength(1)
    return hits[0] as { text: string; lines: string }
  }

  it("gives the full passage that matches, not a cut", async () => {
    const body = `# Long page\n\n${"Filler text about other topics. ".repeat(30)}The zeppelin limit is 40 knots. ${"More filler. ".repeat(30)}End.`
    const hit = await onlyHit("zeppelin", {
      path: "long/page.md",
      title: "Long page",
      body,
    })
    expect(hit.text).toBe(body)
  })

  it("gives the best hit the full passage at the cap of a chunk", async () => {
    // One paragraph with the heading: 2,048 characters, the cap.
    const heading = "# Handbook 0\n\n"
    const text = "handbook word ".repeat(200).slice(0, 2_048 - heading.length)
    await seedPlaneUnits(
      workspaceId,
      Array.from({ length: 6 }, (_, index) => ({
        path: `long/${index}.md`,
        title: `Handbook ${index}`,
        updatedAt: "2026-01-01T00:00:00Z",
        body: `# Handbook ${index}\n\n${text}`,
      })),
    )
    const hits = (await call({ pathPrefix: "long/" })).structuredContent
      ?.hits as Array<{ text: string }>
    expect(hits).toHaveLength(6)
    expect(hits[0]?.text).toMatch(/^# Handbook \d\n\n/)
    expect(hits[0]?.text.slice(heading.length)).toBe(text)
  })

  it("a short comment that matches also shows the start of its unit, also in the lowest hit of a full page", async () => {
    const pull = (index: number) => ({
      path: `long/pull-${index}.md`,
      title: `Mooring rework ${index}`,
      kind: "PullRequest",
      updatedAt: "2026-01-01T00:00:00Z",
      // The query words also come late in the long description.
      body: `# Mooring rework ${index}\n\nThis change adds a second mast lock. ${"More about the lock. ".repeat(60)}It is ready.\n\n### ana\n\nUnrelated words.\n\n### bo\n\nOther words.\n\n### cy\n\nThe zeppelin is ready for review. ${"Please look at it soon. ".repeat(6)}End.`,
    })
    await seedPlaneUnits(
      workspaceId,
      Array.from({ length: 6 }, (_, index) => pull(index)),
    )
    const hits = (
      await call({ query: "zeppelin ready for review", pathPrefix: "long/" })
    ).structuredContent?.hits as Array<{ text: string; lines: string }>
    expect(hits).toHaveLength(6)
    for (const hit of hits) {
      expect(hit.text).toMatch(
        /^# Mooring rework \d\n\nThis change adds a second mast lock\./,
      )
      // File order, with one mark for the text between.
      expect(hit.text).toMatch(/\n\n\[…\]\n\n### cy\n\nThe zeppelin is ready/)
      expect(hit.text).toMatch(/End\.$/)
      expect(hit.lines).toMatch(/^1-3, /)
    }
  })

  it("joins two sections that follow each other with no mark", async () => {
    const body =
      "# Mast\n\nThe zeppelin lands here.\n\n## Limit\n\nThe zeppelin limit is 40 knots."
    const hit = await onlyHit("zeppelin", {
      path: "long/mast.md",
      title: "Mast",
      body,
    })
    expect(hit.text).toBe(body)
  })

  it("joins the parts of a paragraph that the chunker split in a word", async () => {
    const body = `# Split\n\n${"zeppelin".repeat(400)}`
    const hit = await onlyHit("zeppelin", {
      path: "long/split.md",
      title: "Split",
      body,
    })
    expect(hit.text).toBe(body)
  })

  it("marks where the unit goes on before and after a passage, also in a code block", async () => {
    // One section over the cap of a chunk: the chunker splits its code block
    // at the blank lines.
    const step = (name: string) => `# ${name}\nrun ${"x ".repeat(450)}`
    const hit = await onlyHit("zeppelin", {
      path: "long/script.md",
      title: "Script",
      body: `# Script\n\n\`\`\`sh\n${["one", "two", "three", "zeppelin", "zeppelin", "six", "seven"].map(step).join("\n\n")}\n\`\`\``,
    })
    expect(hit.text).toContain("# zeppelin\nrun")
    expect(hit.text).toMatch(/^\[…\]\n\n# three/)
    expect(hit.text).toMatch(/\n\n\[…\]$/)
  })

  it("gives the best hit the most room, and marks each cut at the end of a word", async () => {
    const words = Array.from({ length: 260 }, (_, index) => `w${index}x`)
    const six = (folder: string, body: string) =>
      seedPlaneUnits(
        workspaceId,
        Array.from({ length: 6 }, (_, index) => ({
          path: `${folder}/${index}.md`,
          title: `Handbook ${index}`,
          updatedAt: "2026-01-01T00:00:00Z",
          body,
        })),
      )
    await six("long", `The handbook. ${words.join(" ")}`)
    const hits = (await call({ pathPrefix: "long/" })).structuredContent
      ?.hits as Array<{ text: string }>
    expect(hits).toHaveLength(6)
    const [best, ...lower] = hits.map((hit) => hit.text)
    expect(best).toContain("w259x")
    expect(best).not.toContain("[…]")
    for (const text of lower) {
      expect(text.length).toBeLessThan(best?.length ?? 0)
      expect(text).toMatch(/ w\d+x\n\n\[…\]$/)
    }
    // A match after the cut: the text starts at a word before it and fills
    // its room. The stop words of a question ("what", "the", "is") place no
    // cut.
    await six("late", `${words.join(" ")} The zeppelin limit is 40 knots.`)
    const late = (
      await call({
        query: "What is the zeppelin limit?",
        pathPrefix: "late/",
      })
    ).structuredContent?.hits as Array<{ text: string }>
    expect(late.at(-1)?.text).toMatch(
      /^\[…\]\n\nw\d+x .* w259x The zeppelin limit is 40 knots\.$/,
    )
    expect(late.at(-1)?.text.length).toBeGreaterThan(250)
  })

  it("applies each filter in the Workspace of the call", async () => {
    expect((await call()).structuredContent?.hits).toMatchObject([
      { ref: "runbooks/gateway.md" },
    ])
    for (const filter of [
      { kinds: ["Runbook"] },
      { pathPrefix: "runbooks/" },
      { sources: ["authored"] },
      { updatedAfter: "2026-01-01T00:00:00Z" },
    ]) {
      const result = await call(filter)
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent?.hits).toMatchObject([
        { ref: "runbooks/gateway.md" },
      ])
      expect(result.structuredContent?.hits).toHaveLength(1)
    }
    for (const filter of [
      { kinds: ["Decision"] },
      { pathPrefix: "missing/" },
      { sources: ["linear"] },
      { updatedAfter: "2026-02-01T00:00:00Z" },
    ])
      expect((await call(filter)).structuredContent?.hits).toEqual([])
  })

  it("says plainly when no unit matches; a partial result gets no line (CTX-1665)", async () => {
    const none = await call({
      workspace: "handbook",
      pathPrefix: "missing/",
    })
    expect(none.structuredContent).toMatchObject({
      hits: [],
      noRelevantMatch:
        'No relevant match: no unit in Workspace handbook with pathPrefix "missing/" matches the query. pathPrefix filters the paths of knowledge units, not the files of a linked repository: for those, use search_code with pathGlob, or list_files with repository. Try other words or fewer filters. If none matches, the knowledge has no answer.',
    })
    // Jev does not answer, so the hits have the search order: no line.
    const found = await call({ workspace: "handbook" })
    expect(found.structuredContent?.hits).toHaveLength(1)
    expect(found.structuredContent?.partial).toBe(true)
    expect(found.structuredContent?.noRelevantMatch).toBeUndefined()
    // The most filters: the line stays short, and the page fits.
    const many = (prefix: string) =>
      Array.from({ length: 50 }, (_, i) => `${prefix}-${i}-${"x".repeat(60)}`)
    const most = await call({
      workspace: "handbook",
      kinds: many("kind"),
      sources: many("source"),
    })
    expect(most.isError).not.toBe(true)
    expect(most.structuredContent?.hits).toEqual([])
    expect(
      (most.structuredContent?.noRelevantMatch as string).length,
    ).toBeLessThanOrEqual(600)
  })

  it("names the kinds and sources that the query matches when the kinds or sources filter removes each hit", async () => {
    const guessed = await call({ kinds: ["Chat"], sources: ["slack"] })
    expect(guessed.structuredContent).toMatchObject({
      hits: [],
      noRelevantMatch:
        'No relevant match: no unit in Workspace handbook with kinds ["Chat"], sources ["slack"] matches the query. Without the kinds and sources filters, the query matches units of kinds ["Runbook"] and sources ["authored"]: use these values, or send no kinds and no sources. Try other words or fewer filters.',
    })
    // A filter that no unit of the query passes for another reason: the
    // line stays as before.
    const none = await call({ kinds: ["Runbook"], pathPrefix: "missing/" })
    expect(none.structuredContent?.noRelevantMatch).toContain(
      "If none matches, the knowledge has no answer.",
    )
    expect(none.structuredContent?.noRelevantMatch).not.toContain(
      "Without the kinds and sources filters",
    )
  })

  it("walks cursor pages without duplicates and rejects changed queries and projections", async () => {
    await seedPlaneUnits(workspaceId, [
      {
        path: "runbooks/restart.md",
        title: "Restart handbook",
        updatedAt: "2026-01-01T00:00:00Z",
        body: "# Restart handbook\n\nThe handbook of a restart.",
      },
    ])
    const first = await call({ limit: 1 })
    const cursor = first.structuredContent?.cursor
    expect(cursor).toEqual(expect.any(String))
    expect(first.structuredContent?.hits).toHaveLength(1)
    const second = await call({ limit: 1, cursor })
    expect(second.isError).not.toBe(true)
    const refs = [first, second]
      .flatMap((result) =>
        (result.structuredContent?.hits as Array<{ ref: string }>).map(
          (hit) => hit.ref,
        ),
      )
      .sort()
    expect(refs).toEqual(["runbooks/gateway.md", "runbooks/restart.md"])
    expect(second.structuredContent?.cursor).toBeUndefined()
    expect(
      (await call({ limit: 1, cursor, query: "different" }))._meta?.[
        "ai.ctxpipe/error"
      ],
    ).toMatchObject({ code: "invalid_cursor" })
    expect(
      (await call({ limit: 1, cursor: "broken" }))._meta?.["ai.ctxpipe/error"],
    ).toMatchObject({ code: "invalid_cursor" })
    // A new knowledge run of the Workspace serves another SHA.
    await markReady(workspaceId, "b".repeat(40))
    expect(
      (await call({ limit: 1, cursor }))._meta?.["ai.ctxpipe/error"],
    ).toMatchObject({ code: "stale_cursor", retryable: false })
  })
  it("keeps large pages within both budgets and preserves every ref in the cursor walk", async () => {
    await seedPlaneUnits(
      workspaceId,
      Array.from({ length: 20 }, (_, index) => ({
        path: `large/${index}.md`,
        title: `Handbook ${index}`,
        updatedAt: "2026-01-01T00:00:00Z",
        body: `# Handbook ${index}\n\n${'Handbook "quoted" line with \\ escapes. '.repeat(50)}`,
      })),
    )
    const found: string[] = []
    let cursor: unknown
    for (let page = 0; page < 20; page++) {
      const result = await call({
        pathPrefix: "large/",
        limit: 20,
        ...(cursor ? { cursor } : {}),
      })
      expect(result.isError).not.toBe(true)
      expect(
        JSON.stringify({
          content: result.content,
          structuredContent: result.structuredContent,
        }).length,
      ).toBeLessThanOrEqual(24_000)
      const text = result.content as Array<{ type: string; text: string }>
      expect(Math.ceil((text[0]?.text.length ?? 0) / 4)).toBeLessThanOrEqual(
        4_000,
      )
      const hits = result.structuredContent?.hits as Array<{
        ref: string
        text: string
      }>
      expect(hits.length).toBeGreaterThan(0)
      for (const hit of hits) expect(hit.text).toContain("# Handbook")
      found.push(...hits.map((hit) => hit.ref))
      cursor = result.structuredContent?.cursor
      if (!cursor) break
    }
    expect(cursor).toBeUndefined()
    expect(found).toHaveLength(20)
    expect(new Set(found).size).toBe(20)
  })
  it("gives workspace_not_ready for a Workspace with no projection", async () => {
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .update(workspaces)
        .set({ activeProjectionSha: null, activeRevision: null })
        .where(eq(workspaces.id, workspaceId)),
    )
    expect((await call())._meta?.["ai.ctxpipe/error"]).toMatchObject({
      code: "workspace_not_ready",
      retryable: true,
    })
    const ready = await call({ workspace: "decisions" })
    expect(ready.isError).not.toBe(true)
    expect(ready.structuredContent?.hits).toMatchObject([
      { ref: "linear/task.md" },
    ])
  })

  it("gives workspace_not_ready for a Workspace that the plane does not serve yet", async () => {
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .delete(knowledgeBranchHeads)
        .where(eq(knowledgeBranchHeads.workspaceId, workspaceId)),
    )
    expect((await call())._meta?.["ai.ctxpipe/error"]).toMatchObject({
      code: "workspace_not_ready",
      retryable: true,
    })
  })

  it("does not disclose a foreign Workspace or search an unknown org", async () => {
    const missing = await call({ workspace: "foreign" })
    expect(missing._meta?.["ai.ctxpipe/error"]).toMatchObject({
      code: "workspace_not_found",
    })
    const foreignOrg = `org_foreign_${Date.now()}`
    const foreignId = `${workspaceId}_foreign`
    await seedKnowledgeWorkspace(foreignOrg, foreignId, sha)
    try {
      await withOrgDbContext(foreignOrg, (db) =>
        db
          .update(workspaces)
          .set({ slug: "foreign", desiredDefaultBranch: "main" })
          .where(eq(workspaces.id, foreignId)),
      )
      const denied = await call({ workspace: "foreign" })
      expect(denied._meta?.["ai.ctxpipe/error"]).toEqual(
        missing._meta?.["ai.ctxpipe/error"],
      )
      expect(
        (await call({ org: "unknown-org" }))._meta?.["ai.ctxpipe/error"],
      ).toMatchObject({ code: "org_not_found" })
    } finally {
      await withOrgDbContext(foreignOrg, (db) =>
        db.delete(workspaces).where(eq(workspaces.id, foreignId)),
      )
    }
  })
})
