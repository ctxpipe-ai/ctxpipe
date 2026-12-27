import { rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { matchesGlob } from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
import { HttpResponse, http, passthrough } from "msw"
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

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { useMswServer } from "../../../test/msw.js"
import { recordSpans } from "../../../test/spans.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { repositories } from "../../db/schema/repositories.js"
import { repositoryCheckouts } from "../../db/schema/repository_checkouts.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import type { WorkspaceRevision } from "../../domain/workspaces/revision.js"
import { createKnowledgeStore } from "../../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../../knowledge-store/migrate.js"
import { generateObjectId } from "../../lib/id.js"
import { registerMcpRoutes } from "../../routes/mcp.js"
import { startClickHouse, userUrl } from "../../test/clickhouse.js"
import { withTestRequestLogger } from "../../test/hono-test-logger.js"
import {
  writePlaneDocuments,
  servePlaneHead,
  gitRepository as planeGitRepository,
} from "../../test/knowledge-plane.js"
import { singleFile } from "../../test/mcp-tool-client.js"
import { insertLinkedRepositoryRows } from "../../test/workspace-links-fixture.js"
import { HARD_CAP_CHARS } from "../framework/budget.js"
import { registerMcpReadTools } from "../framework/tool-registry.js"
import { TOOL_ERROR_META_KEY } from "../framework/tool-result.js"
import { listFilesTool } from "./list-files.js"
import { readFilesByRefs, readFileTool } from "./read-file.js"

// The ClickHouse server of the knowledge plane is a real server.
const server = useMswServer(
  http.all(/^http:\/\/127\.0\.0\.1:\d+\//, () => passthrough()),
)
const CODESEARCH = "http://codesearch.test"

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const sha2 = "b".repeat(40)
const spans = recordSpans()
const owner = `ex${suffix}`
const handle = (short: string) => `${owner}/${short}`

let seed: SeededOrg
const foreignOrg = {
  id: generateObjectId("org"),
  slug: `files-foreign-${suffix}`,
}
const paymentsId = generateObjectId("ws")
const platformId = generateObjectId("ws")
const pagingId = generateObjectId("ws")
const sizesId = generateObjectId("ws")
const foreignWorkspaceId = generateObjectId("ws")

const BIG_LINES = Array.from(
  { length: 600 },
  (_, index) => `line ${String(index + 1).padStart(3, "0")} ${"x".repeat(60)}`,
)
/** Lines full of characters that JSON escapes, so each line costs double. */
const QUOTE_LINES = Array.from(
  { length: 300 },
  (_, index) => `${index} ${'"\\'.repeat(40)}`,
)
const UNITS: Record<string, string> = {
  "knowledge/quotes.md": `${QUOTE_LINES.join("\n")}\n`,
  "knowledge/services/payments-api.md":
    "# Payments API\n\nOwns card charges.\nCalls the ledger.\n",
  "knowledge/runbooks/deploy.md": "# Deploy\n\nRun the pipeline.\n",
  "knowledge/big.md": `${BIG_LINES.join("\n")}\n`,
  "knowledge/long-line.md": `${"y".repeat(60_000)}\n`,
  "slack/threads/c1:1728.md": "A thread about limits.\n",
}
const MANY = Array.from(
  { length: 25 },
  (_, index) => `knowledge/many/unit-${String(index).padStart(2, "0")}.md`,
)

/** 100 units whose paths are 55 characters long. */
const WIDE = Array.from(
  { length: 100 },
  (_, index) =>
    `knowledge/wide/${String(index).padStart(3, "0")}-${"n".repeat(33)}.md`,
)
/** A unit with five lines of front matter; its body starts at file line 6. */
const FRONT_MATTER_UNIT = {
  path: "knowledge/front-matter.md",
  frontMatter:
    "---\nkind: Standard\nclaims:\n  - { to: services/gateway.md, predicate: APPLIES_TO, confidence: 0.9 }\n---\n",
  body: "# Rate limits\n\nThe gateway allows 100 calls.\n",
  bodyStartLine: 6,
}
/** The time that the knowledge plane holds for the front matter unit. */
const FRONT_MATTER_UPDATED_AT = new Date("2026-09-01T00:00:00Z")

/** A unit with a long title and long claim strings in its front matter. */
function longFrontMatterFile(body: string, claimCount: number): string {
  const claims = Array.from(
    { length: claimCount },
    (_, index) =>
      `  - to: ${"t".repeat(5_000)}-${index}.md\n    predicate: APPLIES_TO\n    confidence: 0.9\n    source: ${"s".repeat(5_000)}\n`,
  ).join("")
  return `---\nkind: Standard\ntitle: ${"T".repeat(5_000)}\nclaims:\n${claims}---\n${body}`
}

const directories: string[] = []

/** A Git repository with `files` in one commit, removed after the tests. */
function gitRepository(files: Record<string, string>) {
  const repository = planeGitRepository(files)
  directories.push(repository.url)
  return repository
}

/** The SHA that the knowledge plane serves for each Workspace. */
const served: Record<string, string> = {}
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>

/** Complete a knowledge run of `tip` on the default branch of a Workspace. */
async function completeRun(workspaceId: string, tip: string, treeVersion = 1) {
  await servePlaneHead({ orgId: seed.orgId, workspaceId, tip, treeVersion })
}

/** Repository name → repository id (after the seed). */
const seeded = new Map<string, string>()
/** Files of each linked repository checkout. */
const REPOSITORY_FILES: Record<string, Record<string, string>> = {
  "payments-api": {
    "src/limits.ts": "export const LIMIT = 100\nexport const MAX = 5\n",
    "src/index.ts": "export * from './limits'\n",
    "README.md": "# payments-api\n",
  },
  ledger: { "README.md": "# ledger\n" },
  "huge-api": { "README.md": "# huge\n" },
  "other-api": { "README.md": "# other\n" },
}

type Captured = {
  path: string
  body?: Record<string, unknown>
  /** Claims of the codesearch token. */
  claims?: Record<string, unknown>
}
let captured: Captured[] = []

function repositoryOf(id: string): string {
  for (const [short, row] of seeded) if (row === id) return short
  throw new Error(`unknown repository id ${id}`)
}

/**
 * Codesearch for the published checkouts. `files-query` omits a path that
 * is not in the checkout, as codesearch does for a missing file and for a
 * symlink that points out of the checkout.
 */
function codesearch() {
  return [
    http.post(
      `${CODESEARCH}/:repoId/files-query`,
      async ({ request, params }) => {
        const body = (await request.json()) as { paths: string[] }
        const token = request.headers.get("authorization")?.split(".")[1]
        captured.push({
          path: new URL(request.url).pathname,
          body,
          claims: token
            ? JSON.parse(Buffer.from(token, "base64url").toString("utf8"))
            : undefined,
        })
        const files =
          REPOSITORY_FILES[repositoryOf(String(params.repoId))] ?? {}
        const result: Record<string, string> = {}
        for (const path of body.paths) {
          const text = files[path]
          if (text !== undefined)
            result[path] = Buffer.from(text).toString("base64")
        }
        if (repositoryOf(String(params.repoId)) === "payments-api") {
          // A binary file of the checkout.
          if (body.paths.includes("logo.png"))
            result["logo.png"] = Buffer.from([0x89, 0x50, 0, 0, 1]).toString(
              "base64",
            )
        }
        return HttpResponse.json(result)
      },
    ),
    http.post(`${CODESEARCH}/:repoId/glob`, async ({ request, params }) => {
      const body = (await request.json()) as {
        path: string
        pattern: string
        onlyFiles?: boolean
      }
      captured.push({ path: new URL(request.url).pathname, body })
      const files = Object.keys(
        REPOSITORY_FILES[repositoryOf(String(params.repoId))] ?? {},
      )
      const prefix = body.path ? `${body.path}/` : ""
      if (body.onlyFiles) {
        // A glob of files, at any depth below the folder.
        if (!files.some((file) => file.startsWith(prefix))) {
          return HttpResponse.json({ error: "Path not found" }, { status: 404 })
        }
        const entries = files
          .filter(
            (file) =>
              file.startsWith(prefix) &&
              matchesGlob(file.slice(prefix.length), body.pattern),
          )
          .map((file) => ({
            name: file.split("/").at(-1),
            path: file,
            type: "file",
          }))
        return HttpResponse.json({
          entries,
          truncated: false,
          matched: entries.length,
        })
      }
      // "*" lists one level; "{*,*/*}" lists two, and so on.
      const depth = body.pattern === "*" ? 1 : body.pattern.split(",").length
      const children = new Map<string, "file" | "dir">()
      for (const file of files) {
        if (!file.startsWith(prefix)) continue
        const parts = file.slice(prefix.length).split("/")
        for (let level = 1; level <= Math.min(depth, parts.length); level++)
          children.set(
            parts.slice(0, level).join("/"),
            level < parts.length ? "dir" : "file",
          )
      }
      if (children.size === 0) {
        return HttpResponse.json({ error: "Path not found" }, { status: 404 })
      }
      const entries = [...children].map(([relative, type]) => ({
        name: relative.split("/").at(-1),
        path: `${prefix}${relative}`,
        type,
      }))
      return HttpResponse.json({
        entries,
        // The checkout of this repository has more entries than one glob gives.
        truncated: repositoryOf(String(params.repoId)) === "huge-api",
        matched: entries.length,
      })
    }),
  ]
}

function createApp() {
  const app = new Hono<AppEnv>()
  app.use(contextStorage())
  app.use(withTestRequestLogger)
  app.use(evlog())
  app.use("*", async (c, next) => {
    c.set("env", parseEnv(process.env as Record<string, string | undefined>))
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
    registerTools: (mcp: McpServer) =>
      registerMcpReadTools(mcp, [readFileTool, listFilesTool]),
  })
  return app
}

async function connect(): Promise<Client> {
  const app = createApp()
  const client = new Client({ name: "files-test", version: "1.0.0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: async (url, init) => app.request(String(url), init),
      requestInit: { headers: { "x-api-key": seed.orgApiKey } },
    }),
  )
  // The SDK Client checks each result against the output schema after
  // tools/list.
  await client.listTools()
  return client
}

type ToolResult = {
  isError?: boolean
  structuredContent?: Record<string, unknown>
  content?: Array<{ type: string; text?: string }>
  _meta?: Record<string, unknown>
}

let client: Client

/** A `LINKS_TO` relation of a plane document to the unit at `path`. */
const linkTo = (workspaceId: string, path: string) => ({
  srcChunk: 0,
  predicate: "LINKS_TO",
  dstDoc: servingIdForKnowledgePath(workspaceId, path),
  confidence: 1,
  validFrom: null,
  validTo: null,
  source: "git",
  altText: "",
  observedAt: FRONT_MATTER_UPDATED_AT,
})

/** A plane document of the unit at `path`, with no chunks and no relations. */
const linkedDocument = (workspaceId: string, path: string, title: string) => ({
  document: {
    docKey: servingIdForKnowledgePath(workspaceId, path),
    kind: "",
    title,
    path,
    sourceType: "docs",
    source: "",
    summary: "",
    mime: "",
    observedAt: FRONT_MATTER_UPDATED_AT,
  },
  chunks: [],
  relations: [] as ReturnType<typeof linkTo>[],
})

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await client.callTool({
    name,
    arguments: { org: seed.orgSlug, workspace: "payments", ...args },
  })) as ToolResult
}

/**
 * A `read_file` call with one ref: the result, with `structuredContent` set
 * to the one entry of `files`.
 */
async function readOne(args: Record<string, unknown>): Promise<ToolResult> {
  return singleFile(await call("read_file", args))
}

function errorCode(result: ToolResult): unknown {
  expect(result.isError).toBe(true)
  return (result._meta?.[TOOL_ERROR_META_KEY] as { code?: string })?.code
}

describe("read_file and list_files (Postgres + ClickHouse + Git + msw codesearch + MCP SDK Client)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    seed = await seedOrg()
    await getSystemDb().insert(organizations).values({
      id: foreignOrg.id,
      name: foreignOrg.slug,
      slug: foreignOrg.slug,
      createdAt: new Date(),
    })
    clickHouse = await startClickHouse()
    const knowledgeUrl = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(knowledgeUrl, {
      reader: "reader-test",
      writer: "writer-test",
    })
    // The backend reads as the reader user, with SELECT only.
    vi.stubEnv(
      "CLICKHOUSE_URL",
      userUrl(knowledgeUrl, "ctxpipe_reader", "reader-test"),
    )
    const repositoriesOfWorkspaces = {
      [paymentsId]: gitRepository({
        ...UNITS,
        [FRONT_MATTER_UNIT.path]: `${FRONT_MATTER_UNIT.frontMatter}${FRONT_MATTER_UNIT.body}`,
      }),
      [pagingId]: gitRepository(
        Object.fromEntries([...MANY, ...WIDE].map((path) => [path, "x\n"])),
      ),
      [sizesId]: gitRepository({
        "knowledge/long-title.md": longFrontMatterFile("Body.\n", 3),
        "knowledge/huge-front-matter.md": longFrontMatterFile(
          Array.from(
            { length: 40 },
            (_, index) => `${index} ${"w".repeat(2_000)}`,
          ).join("\n"),
          20,
        ),
      }),
    }
    await withOrgDbContext(seed.orgId, async (db) => {
      await db.insert(workspaces).values(
        (
          [
            [paymentsId, "payments"],
            [platformId, "platform"],
            [pagingId, "paging"],
            [sizesId, "sizes"],
          ] as const
        ).map(([id, slug]) => {
          const repository = repositoriesOfWorkspaces[id]
          const url = repository?.url ?? `/tmp/files-${suffix}-${slug}`
          const revision: WorkspaceRevision | null = repository
            ? {
                workspaceId: id,
                generation: 1,
                remote: { url, connectionId: null },
                defaultBranch: "main",
                sha: repository.sha,
                access: "read",
              }
            : null
          return {
            id,
            orgId: seed.orgId,
            slug,
            displayName: slug,
            workspaceRepositoryUrl: url,
            desiredDefaultBranch: "main",
            activeProjectionSha: repository?.sha ?? null,
            activeRevision: revision,
          }
        }),
      )
      await insertLinkedRepositoryRows(db, [
        ...["payments-api", "ledger", "unindexed", "huge-api"].map((short) => ({
          id: generateObjectId("wlr"),
          orgId: seed.orgId,
          workspaceId: paymentsId,
          gitUrl: `https://github.com/${handle(short)}`,
        })),
        {
          id: generateObjectId("wlr"),
          orgId: seed.orgId,
          workspaceId: platformId,
          gitUrl: `https://github.com/${handle("other-api")}`,
        },
      ])
      for (const short of ["payments-api", "ledger", "other-api", "huge-api"]) {
        const id = generateObjectId("repo")
        await db.insert(repositories).values({
          id,
          orgId: seed.orgId,
          name: handle(short),
          gitUrl: `https://github.com/${handle(short)}.git`,
        })
        await db.insert(repositoryCheckouts).values({
          id: generateObjectId("checkout"),
          orgId: seed.orgId,
          repositoryId: id,
          checkoutKey: "default",
          ref: "main",
          commitSha: sha2,
        })
        seeded.set(short, id)
      }
    })
    // The knowledge plane serves each Workspace with a repository.
    for (const [id, repository] of Object.entries(repositoriesOfWorkspaces)) {
      served[id] = repository.sha
      await completeRun(id, repository.sha)
    }
    // The plane holds the time of the front matter unit.
    const writer = createKnowledgeStore(knowledgeUrl)
    try {
      await writePlaneDocuments(
        writer,
        { orgId: seed.orgId, workspaceId: paymentsId },
        [
          {
            document: {
              docKey: servingIdForKnowledgePath(
                paymentsId,
                FRONT_MATTER_UNIT.path,
              ),
              kind: "Standard",
              title: "Rate limits",
              path: FRONT_MATTER_UNIT.path,
              sourceType: "docs",
              source: "",
              summary: "",
              mime: "",
              updatedAt: FRONT_MATTER_UPDATED_AT,
              observedAt: FRONT_MATTER_UPDATED_AT,
            },
            chunks: [],
            relations: [
              linkTo(paymentsId, "knowledge/runbooks/deploy.md"),
              // A mention of a name is no linked item.
              {
                ...linkTo(paymentsId, "knowledge/services/payments-api.md"),
                predicate: "MENTIONS",
              },
            ],
          },
          linkedDocument(paymentsId, "knowledge/runbooks/deploy.md", "Deploy"),
          {
            ...linkedDocument(
              paymentsId,
              "slack/threads/c1:1728.md",
              "Limits thread",
            ),
            chunks: [
              {
                ordinal: 0,
                text: `Limits thread\n\nWe set the [limit](../../${FRONT_MATTER_UNIT.path}) after the outage in May.`,
                startLine: 1,
                endLine: 1,
                embedding: [1, 0, 0],
              },
            ],
            relations: [linkTo(paymentsId, FRONT_MATTER_UNIT.path)],
          },
        ],
      )
    } finally {
      await writer.close()
    }
    // Another org with a Workspace of another slug that the first org must
    // never read.
    const foreign = gitRepository({ "knowledge/secret.md": "foreign secret\n" })
    await withOrgDbContext(foreignOrg.id, (db) =>
      db.insert(workspaces).values({
        id: foreignWorkspaceId,
        orgId: foreignOrg.id,
        slug: "foreign-only",
        displayName: "Foreign",
        workspaceRepositoryUrl: foreign.url,
        desiredDefaultBranch: "main",
        activeProjectionSha: foreign.sha,
      }),
    )
  }, 240_000)

  beforeEach(async () => {
    captured = []
    vi.stubEnv("CODESEARCH_URL", CODESEARCH)
    server.use(...codesearch())
    client = await connect()
  })

  afterEach(async () => {
    await client.close()
  })

  afterAll(async () => {
    if (!seed) return
    for (const org of [seed.orgId, foreignOrg.id]) {
      await withOrgDbContext(org, async (db) => {
        await db.delete(workspaces).where(eq(workspaces.orgId, org))
        await db.delete(repositories).where(eq(repositories.orgId, org))
      })
    }
    await getSystemDb()
      .delete(organizations)
      .where(eq(organizations.id, foreignOrg.id))
    await cleanupSeededOrg(seed)
    await clickHouse?.stop()
    for (const directory of directories)
      rmSync(directory, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  describe("read_file", () => {
    it("reads a knowledge unit by its path and states the served revision", async () => {
      const result = await readOne({
        ref: "knowledge/services/payments-api.md",
      })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        ref: "knowledge/services/payments-api.md",
        served: { branch: "main", sha: served[paymentsId] },
        // The plane holds no document of this unit, so it has no times.
        frontMatter: {
          title: "Payments API",
          source: "authored",
          createdAt: null,
          updatedAt: null,
        },
        content: "# Payments API\n\nOwns card charges.\nCalls the ledger.",
        startLine: 1,
        endLine: 4,
        totalLines: 4,
        nextStartLine: null,
        truncated: false,
      })
      expect(captured).toEqual([])
      const attributes = spans.spanNamed("mcp.tool read_file")?.attributes
      expect(attributes?.["ctxpipe.mcp.result.count"]).toBe(1)
      expect(attributes?.["ctxpipe.mcp.args"]).toMatch(/(^|,)ref(,|$)/)
    })

    it("reads up to 8 refs in one call, in order, each with its linked items; a ref that fails gives its error in its entry (CTX-1907)", async () => {
      const result = await call("read_file", {
        refs: [
          FRONT_MATTER_UNIT.path,
          `${handle("payments-api")}:src/limits.ts`,
          "knowledge/missing.md",
        ],
      })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({
        files: [
          expect.objectContaining({
            ref: FRONT_MATTER_UNIT.path,
            // A short unit comes in full, with its front matter.
            frontMatter: expect.objectContaining({ title: "Rate limits" }),
            linked: [
              expect.objectContaining({ ref: "knowledge/runbooks/deploy.md" }),
              expect.objectContaining({ ref: "slack/threads/c1:1728.md" }),
            ],
            content: "# Rate limits\n\nThe gateway allows 100 calls.",
          }),
          {
            ref: `${handle("payments-api")}:src/limits.ts`,
            served: { branch: "main", sha: sha2 },
            content: "export const LIMIT = 100\nexport const MAX = 5",
            startLine: 1,
            endLine: 2,
            totalLines: 2,
            nextStartLine: null,
            truncated: false,
          },
          {
            ref: "knowledge/missing.md",
            error: {
              code: "unknown_ref",
              message: expect.stringContaining(
                'No file "knowledge/missing.md"',
              ),
              retryable: false,
            },
          },
        ],
      })
      expect(
        spans.spanNamed("mcp.tool read_file")?.attributes?.[
          "ctxpipe.mcp.result.count"
        ],
      ).toBe(2)
    })

    it("keeps a call with 7 long refs that fail and 1 that reads under the hard cap", async () => {
      const result = await call("read_file", {
        refs: [
          "knowledge/runbooks/deploy.md",
          ...Array.from(
            { length: 7 },
            (_, index) => `knowledge/${String(index).repeat(700)}.md`,
          ),
        ],
      })
      expect(result.isError).toBeFalsy()
      expect(JSON.stringify(result).length).toBeLessThan(HARD_CAP_CHARS)
      const files = result.structuredContent?.files as Array<{
        content?: string
        error?: { code: string }
      }>
      expect(files[0]?.content).toBe("# Deploy\n\nRun the pipeline.")
      expect(files.slice(1).map((file) => file.error?.code)).toEqual(
        Array.from({ length: 7 }, () => "unknown_ref"),
      )
      // An error entry keeps the full ref, so the caller knows which failed.
      expect((files[1] as { ref?: string }).ref).toBe(
        `knowledge/${"0".repeat(700)}.md`,
      )
    })

    it("refuses, before any read, refs that cannot fit the result even as error entries", async () => {
      const result = await call("read_file", {
        refs: [
          "knowledge/runbooks/deploy.md",
          ...Array.from(
            { length: 7 },
            (_, index) => `knowledge/${String(index)}${'"'.repeat(1_000)}.md`,
          ),
        ],
      })
      expect(errorCode(result)).toBe("invalid_argument")
    })

    it("answers within the time of a call: a ref that is not read by then gives a retryable error, and the other refs come (CTX-1907)", async () => {
      // A Git host that takes a fetch and never answers.
      const host = createServer(() => undefined)
      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve))
      const { port } = host.address() as AddressInfo
      const [row] = await withOrgDbContext(seed.orgId, (db) =>
        db
          .select({ activeRevision: workspaces.activeRevision })
          .from(workspaces)
          .where(eq(workspaces.id, paymentsId)),
      )
      const revision = row?.activeRevision as WorkspaceRevision
      const setRemote = (url: string) =>
        withOrgDbContext(seed.orgId, (db) =>
          db
            .update(workspaces)
            .set({
              activeRevision: {
                ...revision,
                remote: { ...revision.remote, url },
              },
            })
            .where(eq(workspaces.id, paymentsId)),
        )
      await setRemote(`http://127.0.0.1:${port}/workspace.git`)
      try {
        // The tool gives 8 s; this read gives 1 s.
        const started = Date.now()
        const result = await readFilesByRefs(
          { id: seed.orgId, slug: seed.orgSlug },
          {
            workspace: "payments",
            refs: [
              "knowledge/runbooks/deploy.md",
              `${handle("payments-api")}:src/limits.ts`,
            ],
          },
          1_000,
        )
        expect(Date.now() - started).toBeLessThan(3_000)
        expect(result).toEqual({
          files: [
            {
              ref: "knowledge/runbooks/deploy.md",
              error: {
                code: "internal",
                message:
                  "The read of this ref did not end in 1 s. Read it again.",
                retryable: true,
              },
            },
            expect.objectContaining({
              ref: `${handle("payments-api")}:src/limits.ts`,
              content: "export const LIMIT = 100\nexport const MAX = 5",
            }),
          ],
        })
      } finally {
        await setRemote(revision.remote.url)
        host.closeAllConnections()
        host.close()
      }
    })

    it("gives one entry for each ref, also for a ref that the call gives twice", async () => {
      const result = await call("read_file", {
        refs: ["knowledge/runbooks/deploy.md", "knowledge/runbooks/deploy.md"],
      })
      const files = result.structuredContent?.files as Array<{ ref: string }>
      expect(files.map((file) => file.ref)).toEqual([
        "knowledge/runbooks/deploy.md",
        "knowledge/runbooks/deploy.md",
      ])
    })

    it("takes path as an alias of ref, and fails a call whose refs all fail with the first error", async () => {
      const alias = await readOne({ path: "knowledge/runbooks/deploy.md" })
      // ref and path with the same value name one ref.
      const both = await call("read_file", {
        ref: "knowledge/runbooks/deploy.md",
        path: "knowledge/runbooks/deploy.md",
      })
      expect(both.structuredContent?.files).toHaveLength(1)
      expect(
        errorCode(
          await call("read_file", {
            ref: "knowledge/runbooks/deploy.md",
            path: "knowledge/other.md",
          }),
        ),
      ).toBe("invalid_argument")
      expect(alias.structuredContent).toMatchObject({
        ref: "knowledge/runbooks/deploy.md",
        content: "# Deploy\n\nRun the pipeline.",
      })
      expect(
        errorCode(
          await call("read_file", {
            refs: ["knowledge/missing.md", `${handle("other-api")}:README.md`],
          }),
        ),
      ).toBe("unknown_ref")
      expect(errorCode(await call("read_file", {}))).toBe("invalid_argument")
      expect(
        errorCode(
          await call("read_file", {
            refs: ["knowledge/big.md", "knowledge/quotes.md"],
            startLine: 2,
          }),
        ),
      ).toBe("invalid_argument")
      expect(
        (
          await call("read_file", {
            refs: Array.from({ length: 9 }, (_, i) => `knowledge/${i}.md`),
          })
        ).isError,
      ).toBe(true)
    })

    it("shares the budget of one read among the refs: a short file comes in full, and the long ones page", async () => {
      const result = await call("read_file", {
        refs: [
          "knowledge/big.md",
          "knowledge/runbooks/deploy.md",
          "knowledge/quotes.md",
          "knowledge/long-line.md",
        ],
      })
      expect(result.isError).toBeFalsy()
      expect(JSON.stringify(result).length).toBeLessThan(HARD_CAP_CHARS)
      const files = result.structuredContent?.files as Array<{
        ref: string
        content: string
        nextStartLine: number | null
        truncated: boolean
      }>
      expect(files.map((file) => file.ref)).toEqual([
        "knowledge/big.md",
        "knowledge/runbooks/deploy.md",
        "knowledge/quotes.md",
        "knowledge/long-line.md",
      ])
      expect(files[1]?.content).toBe("# Deploy\n\nRun the pipeline.")
      expect(files[0]?.content.length).toBeGreaterThan(0)
      expect(files[0]?.nextStartLine).toEqual(expect.any(Number))
      expect(files[2]?.nextStartLine).toEqual(expect.any(Number))
      expect(files[3]?.truncated).toBe(true)
    })

    it("reads a path with a colon as a unit when the part before the colon is not a handle", async () => {
      const result = await readOne({
        ref: "slack/threads/c1:1728.md",
      })
      expect(result.structuredContent).toMatchObject({
        ref: "slack/threads/c1:1728.md",
        content: "A thread about limits.",
      })
    })

    it("reads a repository file by handle:path from the published checkout", async () => {
      const result = await readOne({
        ref: `${handle("payments-api")}:src/limits.ts`,
      })
      expect(result.structuredContent).toEqual({
        ref: `${handle("payments-api")}:src/limits.ts`,
        served: { branch: "main", sha: sha2 },
        content: "export const LIMIT = 100\nexport const MAX = 5",
        startLine: 1,
        endLine: 2,
        totalLines: 2,
        nextStartLine: null,
        truncated: false,
      })
      expect(captured.map((request) => request.path)).toEqual([
        `/${seeded.get("payments-api")}/files-query`,
      ])
    })

    it("accepts the host/owner/name and git URL forms of a handle and answers with the handle", async () => {
      const result = await readOne({
        ref: `github.com/${handle("payments-api")}:README.md`,
      })
      expect(result.structuredContent).toMatchObject({
        ref: `${handle("payments-api")}:README.md`,
        content: "# payments-api",
      })
    })

    it("reads and lists a repository by its name alone when one linked repository has that name", async () => {
      const read = await readOne({ ref: "payments-api:README.md" })
      expect(read.structuredContent).toMatchObject({
        ref: `${handle("payments-api")}:README.md`,
        content: "# payments-api",
      })
      const listed = await call("list_files", { repository: "payments-api" })
      expect(listed.structuredContent).toMatchObject({
        repository: handle("payments-api"),
        entries: expect.arrayContaining([
          expect.objectContaining({
            ref: `${handle("payments-api")}:README.md`,
          }),
        ]),
      })
    })

    it("pages a long file with nextStartLine and gives each line once", async () => {
      const lines: string[] = []
      let startLine: number | null = 1
      let pages = 0
      while (startLine !== null) {
        const result = await readOne({
          ref: "knowledge/big.md",
          startLine,
        })
        expect(result.isError).toBeFalsy()
        expect(JSON.stringify(result).length).toBeLessThan(HARD_CAP_CHARS)
        const page = result.structuredContent as {
          content: string
          startLine: number
          endLine: number
          totalLines: number
          nextStartLine: number | null
        }
        expect(page.startLine).toBe(startLine)
        expect(page.totalLines).toBe(600)
        lines.push(...page.content.split("\n"))
        expect(lines).toHaveLength(page.endLine)
        startLine = page.nextStartLine
        pages += 1
      }
      expect(pages).toBeGreaterThan(1)
      expect(lines).toEqual(BIG_LINES)
    })

    it("reads only the asked line range", async () => {
      const result = await readOne({
        ref: "knowledge/big.md",
        startLine: 10,
        endLine: 12,
      })
      expect(result.structuredContent).toMatchObject({
        content: BIG_LINES.slice(9, 12).join("\n"),
        startLine: 10,
        endLine: 12,
        totalLines: 600,
        // The asked range ends here; totalLines tells that more lines exist.
        nextStartLine: null,
      })
    })

    it("cuts a line that is over the budget and stays under the hard cap", async () => {
      const result = await readOne({ ref: "knowledge/long-line.md" })
      expect(result.isError).toBeFalsy()
      expect(JSON.stringify(result).length).toBeLessThan(HARD_CAP_CHARS)
      expect(result.structuredContent).toMatchObject({
        startLine: 1,
        endLine: 1,
        truncated: true,
        nextStartLine: null,
      })
    })

    it("refuses an excluded repository before it calls codesearch", async () => {
      const result = await readOne({
        ref: `${handle("payments-api")}:src/limits.ts`,
        excludeRepositories: [`git@github.com:${handle("payments-api")}.git`],
      })
      expect(errorCode(result)).toBe("excluded_repository")
      expect(captured).toEqual([])
    })

    it("reads a unit when the call excludes a repository", async () => {
      const result = await readOne({
        ref: "knowledge/runbooks/deploy.md",
        excludeRepositories: [handle("payments-api")],
      })
      expect(result.structuredContent).toMatchObject({
        content: "# Deploy\n\nRun the pipeline.",
      })
    })

    it("refuses a repository ref that the Workspace does not link, and names the linked repositories", async () => {
      const result = await readOne({
        ref: `${handle("other-api")}:README.md`,
      })
      expect(errorCode(result)).toBe("repository_not_found")
      expect(result.content?.[0]?.text).toContain(
        `It links: ${handle("huge-api")}, ${handle("ledger")}, ${handle("payments-api")}, ${handle("unindexed")}.`,
      )
      expect(captured).toEqual([])
    })

    it("needs workspace for each read when the org has more than one Workspace", async () => {
      // The org has more than one Workspace: the call does not guess, and
      // the error names the valid values.
      for (const ref of [
        `${handle("other-api")}:README.md`,
        "knowledge/runbooks/deploy.md",
      ]) {
        const result = await readOne({ workspace: undefined, ref })
        expect(errorCode(result)).toBe("invalid_argument")
        expect(result.content?.[0]?.text).toContain(
          "This call needs workspace. Valid values: paging, payments, platform, sizes.",
        )
      }
      expect(captured).toEqual([])
    })

    it("names the valid Workspaces for an unknown workspace", async () => {
      const result = await readOne({
        workspace: "paymnts",
        ref: "knowledge/runbooks/deploy.md",
      })
      expect(errorCode(result)).toBe("workspace_not_found")
      expect(result.content?.[0]?.text).toContain(
        "Valid values: paging, payments, platform, sizes.",
      )
    })

    it("sends the served SHA to the repository read", async () => {
      await readOne({
        ref: `${handle("payments-api")}:README.md`,
      })
      expect(captured[0]?.claims).toMatchObject({
        repositoryRevisions: [{ sha: sha2 }],
      })
    })

    it.each([".git/config", "src/.git/hooks/pre-commit"])(
      "refuses the .git path %j in a repository ref",
      async (path) => {
        const result = await readOne({
          ref: `${handle("payments-api")}:${path}`,
        })
        expect(errorCode(result)).toBe("invalid_ref")
        expect(captured).toEqual([])
      },
    )

    it("counts the front matter in the lines of a unit, as search_knowledge does", async () => {
      const result = await readOne({ ref: FRONT_MATTER_UNIT.path })
      expect(result.structuredContent).toEqual({
        ref: FRONT_MATTER_UNIT.path,
        served: { branch: "main", sha: served[paymentsId] },
        // The front matter is its own field, not lines of content.
        frontMatter: {
          kind: "Standard",
          title: "Rate limits",
          source: "authored",
          createdAt: null,
          updatedAt: FRONT_MATTER_UPDATED_AT.toISOString(),
          claims: [
            {
              to: "services/gateway.md",
              predicate: "APPLIES_TO",
              confidence: 0.9,
            },
          ],
        },
        // The links in both directions; not the mention of the unit.
        linked: [
          {
            ref: "knowledge/runbooks/deploy.md",
            title: "Deploy",
            relation: "links to",
          },
          {
            ref: "slack/threads/c1:1728.md",
            title: "Limits thread",
            relation: "linked from",
            reason: "We set the limit after the outage in May.",
          },
        ],
        content: "# Rate limits\n\nThe gateway allows 100 calls.",
        startLine: FRONT_MATTER_UNIT.bodyStartLine,
        endLine: 8,
        totalLines: 8,
        nextStartLine: null,
        truncated: false,
      })
      const range = await readOne({
        ref: FRONT_MATTER_UNIT.path,
        startLine: 8,
        endLine: 8,
      })
      expect(range.structuredContent).toMatchObject({
        content: "The gateway allows 100 calls.",
        startLine: 8,
        endLine: 8,
      })
      // A later page does not repeat the front matter.
      expect(range.structuredContent).not.toHaveProperty("frontMatter")
      expect(
        errorCode(
          await readOne({
            ref: FRONT_MATTER_UNIT.path,
            startLine: 1,
            endLine: 3,
          }),
        ),
      ).toBe("invalid_argument")
    })

    describe("front matter size", () => {
      it("cuts a long title and long claim strings, and keeps the front matter", async () => {
        const result = await readOne({
          workspace: "sizes",
          ref: "knowledge/long-title.md",
        })
        const frontMatter = result.structuredContent?.frontMatter as {
          title: string
          claims: Array<{ to: string; source: string }>
        }
        expect(frontMatter.title).toHaveLength(200)
        expect(frontMatter.claims).toHaveLength(3)
        for (const claim of frontMatter.claims) {
          expect(claim.to.length).toBeLessThanOrEqual(200)
          expect(claim.source.length).toBeLessThanOrEqual(200)
        }
        expect(result.structuredContent?.content).toBe("Body.")
      })

      it("leaves out front matter that is still too large, and a page walk moves forward", async () => {
        let startLine: number | null = 1
        let pages = 0
        const seen: number[] = []
        while (startLine !== null) {
          const result = await readOne({
            workspace: "sizes",
            ref: "knowledge/huge-front-matter.md",
            startLine,
          })
          expect(result.isError).toBeFalsy()
          const page = result.structuredContent as {
            content: string
            startLine: number
            nextStartLine: number | null
            frontMatterOmitted?: boolean
          }
          if (pages === 0) {
            expect(page.frontMatterOmitted).toBe(true)
            expect(page).not.toHaveProperty("frontMatter")
          }
          expect(page.content.length).toBeGreaterThan(0)
          if (page.nextStartLine !== null) {
            expect(page.nextStartLine).toBeGreaterThan(startLine)
          }
          seen.push(page.startLine)
          startLine = page.nextStartLine
          pages += 1
          expect(pages).toBeLessThan(50)
        }
        expect(pages).toBeGreaterThan(1)
        expect(new Set(seen).size).toBe(seen.length)
      })
    })

    it("fits lines full of quotes and backslashes in the hard cap, and loses no line in a page walk", async () => {
      const lines: string[] = []
      let startLine: number | null = 1
      let pages = 0
      while (startLine !== null) {
        const result = await readOne({
          ref: "knowledge/quotes.md",
          startLine,
        })
        expect(result.isError).toBeFalsy()
        expect(JSON.stringify(result).length).toBeLessThanOrEqual(
          HARD_CAP_CHARS,
        )
        const page = result.structuredContent as {
          content: string
          nextStartLine: number | null
          truncated: boolean
        }
        expect(page.truncated).toBe(false)
        lines.push(...page.content.split("\n"))
        startLine = page.nextStartLine
        pages += 1
      }
      expect(pages).toBeGreaterThan(1)
      expect(lines).toEqual(QUOTE_LINES)
    })

    it("gives workspace_not_ready for a linked repository with no index", async () => {
      const result = await readOne({
        ref: `${handle("unindexed")}:README.md`,
      })
      expect(errorCode(result)).toBe("workspace_not_ready")
      expect(captured).toEqual([])
    })

    it.each([
      "knowledge/../secrets.md",
      "/etc/passwd",
      "../../etc/passwd",
      `${handle("payments-api")}:../../etc/passwd`,
      `${handle("payments-api")}:/etc/passwd`,
      `${handle("payments-api")}:src//limits.ts`,
    ])("refuses the path traversal %j before any read", async (ref) => {
      const result = await readOne({ ref })
      expect(errorCode(result)).toBe("invalid_ref")
      expect(captured).toEqual([])
    })

    it("gives unknown_ref for a file that the checkout does not give, as a symlink out of the checkout", async () => {
      const result = await readOne({
        ref: `${handle("payments-api")}:escape-link.txt`,
      })
      expect(errorCode(result)).toBe("unknown_ref")
    })

    it("refuses a binary repository file", async () => {
      const result = await readOne({
        ref: `${handle("payments-api")}:logo.png`,
      })
      expect(errorCode(result)).toBe("invalid_argument")
    })

    it("gives unknown_ref for a unit that the projection does not hold", async () => {
      const result = await readOne({ ref: "knowledge/missing.md" })
      expect(errorCode(result)).toBe("unknown_ref")
    })

    it("never reads a unit of another org", async () => {
      expect(errorCode(await readOne({ ref: "knowledge/secret.md" }))).toBe(
        "unknown_ref",
      )
      expect(
        errorCode(
          await readOne({
            workspace: "foreign-only",
            ref: "knowledge/secret.md",
          }),
        ),
      ).toBe("workspace_not_found")
      expect(
        errorCode(
          await readOne({
            org: foreignOrg.slug,
            workspace: "foreign-only",
            ref: "knowledge/secret.md",
          }),
        ),
      ).toBe("org_not_found")
    })

    it("gives workspace_not_ready before the first projection", async () => {
      const result = await readOne({
        workspace: "platform",
        ref: "knowledge/a.md",
      })
      expect(errorCode(result)).toBe("workspace_not_ready")
    })

    it("refuses an endLine before the startLine", async () => {
      const result = await readOne({
        ref: "knowledge/big.md",
        startLine: 5,
        endLine: 4,
      })
      expect(errorCode(result)).toBe("invalid_argument")
    })
  })

  describe("list_files", () => {
    it("lists two folder levels of the Workspace repository with sizes and unit counts", async () => {
      const size = (path: string) => Buffer.byteLength(UNITS[path] ?? "")
      const root = await call("list_files", {})
      // Retrieval facts (CTX-1137): the count of entries.
      expect(spans.spanNamed("mcp.tool list_files")?.attributes).toMatchObject({
        "ctxpipe.mcp.result.count": (
          root.structuredContent as { entries: unknown[] }
        ).entries.length,
      })
      expect(root.structuredContent).toEqual({
        repository: null,
        path: "",
        served: { branch: "main", sha: served[paymentsId] },
        entries: [
          { path: "knowledge", type: "dir", units: 6 },
          {
            path: "knowledge/big.md",
            type: "file",
            ref: "knowledge/big.md",
            size: size("knowledge/big.md"),
          },
          {
            path: "knowledge/front-matter.md",
            type: "file",
            ref: "knowledge/front-matter.md",
            size: Buffer.byteLength(FRONT_MATTER_UNIT.body),
          },
          {
            path: "knowledge/long-line.md",
            type: "file",
            ref: "knowledge/long-line.md",
            size: size("knowledge/long-line.md"),
          },
          {
            path: "knowledge/quotes.md",
            type: "file",
            ref: "knowledge/quotes.md",
            size: size("knowledge/quotes.md"),
          },
          { path: "knowledge/runbooks", type: "dir", units: 1 },
          { path: "knowledge/services", type: "dir", units: 1 },
          { path: "slack", type: "dir", units: 1 },
          { path: "slack/threads", type: "dir", units: 1 },
        ],
      })
      const knowledge = await call("list_files", {
        path: "knowledge/",
        depth: 1,
      })
      expect(knowledge.structuredContent).toMatchObject({
        path: "knowledge",
        entries: [
          { path: "knowledge/big.md", type: "file" },
          { path: "knowledge/front-matter.md", type: "file" },
          { path: "knowledge/long-line.md", type: "file" },
          { path: "knowledge/quotes.md", type: "file" },
          { path: "knowledge/runbooks", type: "dir", units: 1 },
          { path: "knowledge/services", type: "dir", units: 1 },
        ],
      })
      const runbooks = await call("list_files", {
        path: "knowledge",
        depth: 1,
        glob: "**/d*.md",
      })
      expect(runbooks.structuredContent).toMatchObject({
        entries: [
          {
            path: "knowledge/runbooks/deploy.md",
            type: "file",
            size: size("knowledge/runbooks/deploy.md"),
          },
        ],
      })
      expect((await call("list_files", { depth: 6 })).isError).toBe(true)
      expect(captured).toEqual([])
    })

    it("lists two folder levels of a linked repository with handle:path refs", async () => {
      const result = await call("list_files", {
        repository: `https://github.com/${handle("payments-api")}.git`,
      })
      expect(result.structuredContent).toEqual({
        repository: handle("payments-api"),
        path: "",
        served: { branch: "main", sha: sha2 },
        entries: [
          {
            path: "README.md",
            type: "file",
            ref: `${handle("payments-api")}:README.md`,
          },
          { path: "src", type: "dir" },
          {
            path: "src/index.ts",
            type: "file",
            ref: `${handle("payments-api")}:src/index.ts`,
          },
          {
            path: "src/limits.ts",
            type: "file",
            ref: `${handle("payments-api")}:src/limits.ts`,
          },
        ],
      })
      expect(captured.at(-1)?.body).toMatchObject({ pattern: "{*,*/*}" })
      const globbed = await call("list_files", {
        repository: handle("payments-api"),
        glob: "src/l*.ts",
      })
      expect(
        (
          globbed.structuredContent as { entries: Array<{ path: string }> }
        ).entries.map((entry) => entry.path),
      ).toEqual(["src/limits.ts"])
      expect(globbed.structuredContent).not.toHaveProperty("truncated")
      // A glob matches at any depth: depth does not hide a deeper file.
      const deep = await call("list_files", {
        repository: handle("payments-api"),
        depth: 1,
        glob: "**/*.ts",
      })
      expect(deep.structuredContent).toMatchObject({
        entries: [
          {
            path: "src/index.ts",
            type: "file",
            ref: `${handle("payments-api")}:src/index.ts`,
          },
          {
            path: "src/limits.ts",
            type: "file",
            ref: `${handle("payments-api")}:src/limits.ts`,
          },
        ],
      })
      expect(deep.structuredContent).not.toHaveProperty("truncated")
      expect(captured.at(-1)?.body).toMatchObject({
        pattern: "**/*.ts",
        onlyFiles: true,
      })
      // A glob that matches no file of a folder that exists is an empty list.
      const none = await call("list_files", {
        repository: handle("payments-api"),
        path: "src",
        glob: "**/*.py",
      })
      expect(none.isError).toBeFalsy()
      expect(none.structuredContent).toMatchObject({ entries: [] })
      const src = await call("list_files", {
        repository: handle("payments-api"),
        path: "src",
      })
      const refs = (
        src.structuredContent as { entries: Array<{ ref?: string }> }
      ).entries.map((entry) => entry.ref)
      for (const ref of refs) {
        const read = await readOne({ ref })
        expect(read.isError).toBeFalsy()
      }
    })

    it("pages a large folder with a cursor and lists each entry once", async () => {
      const seen: string[] = []
      let cursor: string | undefined
      let pages = 0
      do {
        const result = await call("list_files", {
          workspace: "paging",
          path: "knowledge/many",
          limit: 10,
          ...(cursor ? { cursor } : {}),
        })
        const page = result.structuredContent as {
          entries: Array<{ path: string }>
          cursor?: string
        }
        seen.push(...page.entries.map((entry) => entry.path))
        cursor = page.cursor
        pages += 1
      } while (cursor)
      expect(pages).toBe(3)
      expect(seen).toEqual(MANY)
    })

    it("fits 100 entries with 55-character paths in the hard cap and pages each once", async () => {
      expect(WIDE[0]).toHaveLength(55)
      const seen: string[] = []
      let cursor: string | undefined
      let pages = 0
      do {
        const result = await call("list_files", {
          workspace: "paging",
          path: "knowledge/wide",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
        expect(result.isError).toBeFalsy()
        expect(JSON.stringify(result).length).toBeLessThanOrEqual(
          HARD_CAP_CHARS,
        )
        const page = result.structuredContent as {
          entries: Array<{ path: string }>
          cursor?: string
        }
        seen.push(...page.entries.map((entry) => entry.path))
        cursor = page.cursor
        pages += 1
      } while (cursor)
      expect(pages).toBeGreaterThan(1)
      expect(seen).toEqual(WIDE)
    })

    it("returns truncated when codesearch has more entries than one listing", async () => {
      const result = await call("list_files", {
        repository: handle("huge-api"),
      })
      expect(result.structuredContent).toMatchObject({
        repository: handle("huge-api"),
        truncated: true,
      })
      expect(captured[0]?.body).toMatchObject({
        pattern: "{*,*/*}",
        limit: 5_000,
      })
    })

    it("refuses a .git folder of a repository", async () => {
      const result = await call("list_files", {
        repository: handle("payments-api"),
        path: ".git/objects",
      })
      expect(errorCode(result)).toBe("invalid_ref")
      expect(captured).toEqual([])
    })

    it("gives stale_cursor after a new knowledge run", async () => {
      const first = await call("list_files", {
        workspace: "paging",
        path: "knowledge/many",
        limit: 10,
      })
      const cursor = (first.structuredContent as { cursor: string }).cursor
      await completeRun(pagingId, served[pagingId] as string, 2)
      const result = await call("list_files", {
        workspace: "paging",
        path: "knowledge/many",
        limit: 10,
        cursor,
      })
      expect(errorCode(result)).toBe("stale_cursor")
    })

    it("refuses an excluded repository before it calls codesearch", async () => {
      const result = await call("list_files", {
        repository: handle("payments-api"),
        excludeRepositories: [`https://github.com/${handle("payments-api")}`],
      })
      expect(errorCode(result)).toBe("excluded_repository")
      expect(captured).toEqual([])
    })

    it("refuses a repository that the Workspace does not link", async () => {
      const result = await call("list_files", {
        repository: handle("other-api"),
      })
      expect(errorCode(result)).toBe("repository_not_found")
      expect(captured).toEqual([])
    })

    it.each(["../", "knowledge/../..", "/etc"])(
      "refuses the folder %j before any read",
      async (path) => {
        for (const repository of [undefined, handle("payments-api")]) {
          const result = await call("list_files", {
            path,
            ...(repository ? { repository } : {}),
          })
          expect(errorCode(result)).toBe("invalid_ref")
        }
        expect(captured).toEqual([])
      },
    )

    it("gives unknown_ref for a folder that does not exist, and names the repository argument for a Workspace folder", async () => {
      const text = (result: ToolResult) =>
        (result._meta?.[TOOL_ERROR_META_KEY] as { message?: string })?.message
      const unit = await call("list_files", { path: "nothing-here" })
      expect(errorCode(unit)).toBe("unknown_ref")
      expect(text(unit)).toContain(
        'No folder "nothing-here" in the Workspace repository (knowledge units). For a folder of a linked repository, send repository.',
      )
      const linked = await call("list_files", {
        repository: handle("payments-api"),
        path: "nothing-here",
      })
      expect(errorCode(linked)).toBe("unknown_ref")
      expect(text(linked)).toContain(
        'No folder "nothing-here". Call list_files without path',
      )
    })

    it("never lists a unit of another org", async () => {
      const result = await call("list_files", { path: "knowledge" })
      const paths = (
        result.structuredContent as { entries: Array<{ path: string }> }
      ).entries.map((entry) => entry.path)
      expect(paths).not.toContain("knowledge/secret.md")
      expect(
        errorCode(await call("list_files", { workspace: "foreign-only" })),
      ).toBe("workspace_not_found")
    })
  })
})
