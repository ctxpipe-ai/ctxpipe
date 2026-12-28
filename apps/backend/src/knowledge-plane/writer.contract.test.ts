import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { type ClickHouseClient, createClient } from "@clickhouse/client"
import { config } from "dotenv"
import { and, eq } from "drizzle-orm"
import { bypass, HttpResponse, http, passthrough } from "msw"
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
import { stringify } from "yaml"
import { z } from "zod"

import { madeUpPrivateKey } from "../../test/made-up-key.js"
import { recordSpans } from "../../test/spans.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { knowledgeBranchHeads } from "../db/schema/knowledge_state.js"
import { workspaces } from "../db/schema/workspaces.js"
import { servingIdForKnowledgePath } from "../domain/workspaces/hydrate.js"
import {
  createKnowledgeStore,
  type KnowledgeReadScope,
  type KnowledgeStore,
  ORG_SETTING,
  REFERENCE_TARGET_PREFIX,
} from "../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../knowledge-store/migrate.js"
import {
  deleteBranchHead,
  getBranchHead,
  getKnowledgeState,
  listBranchHeads,
  readyKnowledgeHeads,
} from "../models/knowledge-state.js"
import { createLogger, withLogger } from "../observability/logger.js"
import { textEmbeddingConfig } from "../retrieval/embeddings/textEmbeddings.js"
import { renderGithubPullRequest } from "../services/github/pull-request-mirror/converter.js"
import {
  gitlabIssueFile,
  gitlabMergeRequestFile,
} from "../services/gitlab/converter.js"
import {
  renderLinearEntity,
  renderLinearIssue,
} from "../services/linear/converter.js"
import { startClickHouse, userUrl } from "../test/clickhouse.js"
import { shopIssue } from "../test/github-issue.js"
import { Remote } from "../test/knowledge-remote.js"
import { linearIssueFile } from "../test/linear-issue.js"
import { cleanUpKnowledgePlane } from "./cleanup.js"
import { projectKnowledgePlane } from "./writer.js"

/*
 * The projection writer of ADR-067 and ADR-071 against real collaborators: a
 * real Git remote (`file://`), Postgres (`knowledge_state`), and ClickHouse
 * of the pinned image as the writer user. msw answers the embedding API and
 * the vision model. The file converter is the real CLI of this checkout.
 */

const here = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(here, "../../.env.local"), quiet: true })

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_kwriter_${suffix}`
const observedAt = new Date("2026-11-19T10:11:12.345Z")
const tables = [
  "documents",
  "chunks",
  "relations",
  "relations_in",
  "doc_refs",
] as const
const EMBEDDINGS_URL = "https://embeddings.test/api/v1/embeddings"
const VISION_URL = "https://embeddings.test/api/v1/chat/completions"

/**
 * The vision calls. The reading of an image comes from its bytes alone, so
 * the same image always gives the same text. An image whose bytes say
 * "This is text" gets a 400, a refusal of the model.
 */
const vision = { calls: 0 }
const visionReading = (label: string) => ({
  description: `A diagram ${label}.`,
  text: label,
  diagram: {
    kind: "graph",
    direction: "LR",
    groups: [],
    nodes: [
      { id: "a", label: `Service ${label}`, group: "" },
      { id: "b", label: "Database", group: "" },
    ],
    edges: [{ from: "a", to: "b", label: "SQL", arrow: "forward" }],
    participants: [],
    messages: [],
  },
})

/**
 * A vector that only the text of the input decides. Most of its values are
 * not BFloat16 values, so the stored vector is not the vector of the answer.
 */
function vectorOf(text: string): number[] {
  const digest = createHash("sha256").update(text).digest()
  return Array.from(
    { length: textEmbeddingConfig.dimensions },
    (_, i) => ((digest[i % digest.length] ?? 0) - 128) / 100,
  )
}

/**
 * The embedding requests; `failAt` answers that request (1-based) with a 401,
 * an error that fails the run. `inputs` holds the texts of each request.
 */
const embeddings = {
  requests: 0,
  failAt: 0,
  inputs: [] as string[][],
}
const msw = setupServer(
  http.post(EMBEDDINGS_URL, async ({ request }) => {
    embeddings.requests++
    if (embeddings.requests === embeddings.failAt)
      return HttpResponse.json({ error: "down" }, { status: 401 })
    const body = (await request.json()) as { input: string[] }
    embeddings.inputs.push(body.input)
    return HttpResponse.json({
      data: body.input.map((input, index) => ({
        index,
        embedding: vectorOf(input),
      })),
    })
  }),
  http.post(VISION_URL, async ({ request }) => {
    vision.calls++
    const body = z
      .object({ model: z.string(), messages: z.array(z.unknown()) })
      .parse(await request.json())
    const image = Buffer.from(
      JSON.stringify(body.messages).match(/base64,([A-Za-z0-9+/=]+)/)?.[1] ??
        "",
      "base64",
    )
    if (image.includes("This is text"))
      return HttpResponse.json({ error: { message: "bad" } }, { status: 400 })
    const label = createHash("sha256").update(image).digest("hex").slice(0, 8)
    return HttpResponse.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify(visionReading(label)) } }],
      usage: { cost: 0.001 },
    })
  }),
  // The statements to ClickHouse: see `fault`.
  http.post("*", async ({ request }) => {
    if (!clickHouseOrigin || new URL(request.url).origin !== clickHouseOrigin)
      return undefined
    // An INSERT sends its statement in the URL, and the others in the body.
    const statement = (
      new URL(request.url).searchParams.get("query") ??
      (await request.clone().text())
    ).trim()
    if (/^(INSERT|DELETE)/.test(statement))
      fault.writes.push(statement.split(/\s+/).slice(0, 3).join(" "))
    const fail =
      fault.match.test(statement) && ++fault.statements === fault.failAt
    // Without a content length, the client waits for the end of the body
    // until its timeout.
    const error = "Code: 1000. DB::Exception: the worker crashed"
    const crash = () =>
      new HttpResponse(error, {
        status: 500,
        headers: { "content-length": String(error.length) },
      })
    if (fail && !fault.after) return crash()
    if (!fail) {
      // A DELETE that the server refuses fails the run, so each DELETE
      // before the crash got a success.
      if (statement.startsWith("DELETE")) fault.deletes++
      return passthrough()
    }
    // Send the statement, wait until ClickHouse applied it, then crash.
    // fetch refuses the transfer-encoding header of the client.
    const headers = new Headers(request.headers)
    headers.delete("transfer-encoding")
    const applied = await fetch(
      bypass(request.url, {
        method: "POST",
        headers,
        body: await request.clone().arrayBuffer(),
      }),
    )
    await applied.arrayBuffer()
    if (!applied.ok) throw new Error(`ClickHouse refused: ${statement}`)
    return crash()
  }),
)

/**
 * The statements to ClickHouse. The statement `failAt` (1-based) of those
 * whose text matches `match` fails, as a worker that dies there: before it
 * gets to ClickHouse, or with `after`, when ClickHouse applied it. With
 * `failAt` 0, no statement fails. `deletes` counts the DELETEs that got a
 * success, so not the DELETE that fails after ClickHouse applied it.
 * `writes` holds the start of each INSERT and DELETE, in order.
 */
const fault = {
  match: /./,
  failAt: 0,
  after: false,
  statements: 0,
  deletes: 0,
  writes: [] as string[],
}
let clickHouseOrigin: string | undefined

const spans = recordSpans()
let stopClickHouse: (() => Promise<void>) | undefined
let admin: ClickHouseClient
let store: KnowledgeStore
const workspaceIds: string[] = []
beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  initDb(process.env.DATABASE_URL)
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Knowledge writer",
    createdAt: new Date(),
  })
  msw.listen({ onUnhandledFrame: "bypass" })
  const clickhouse = await startClickHouse()
  stopClickHouse = clickhouse.stop
  const adminUrl = await clickhouse.freshDatabase()
  // The writer user of the worker (ADR-066 decision 9).
  await migrateKnowledgeStore(adminUrl, {
    reader: "reader-test",
    writer: "writer-test",
  })
  admin = createClient({ url: adminUrl })
  store = createKnowledgeStore(
    userUrl(adminUrl, "ctxpipe_writer", "writer-test"),
  )
  clickHouseOrigin = new URL(adminUrl).origin
}, 240_000)

afterAll(async () => {
  msw.close()
  await store?.close()
  await admin?.close()
  await stopClickHouse?.()
  for (const workspaceId of workspaceIds)
    await withOrgDbContext(orgId, (db) =>
      db.delete(workspaces).where(eq(workspaces.id, workspaceId)),
    )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await closeDb()
})

beforeEach(() => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  // A gateway in front of OpenRouter: the route of hosted.
  vi.stubEnv("MODEL_PROVIDER", "openrouter")
  vi.stubEnv("MODEL_PROVIDER_URL", "https://embeddings.test/api/v1")
  embeddings.requests = 0
  embeddings.failAt = 0
  embeddings.inputs = []
  vision.calls = 0
  Object.assign(fault, {
    match: /./,
    failAt: 0,
    after: false,
    statements: 0,
    deletes: 0,
    writes: [],
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/** A Workspace row in Postgres, for `knowledge_state`. */
async function newWorkspace(): Promise<string> {
  const workspaceId = `ws_test_kwriter_${workspaceIds.length}_${suffix}`
  workspaceIds.push(workspaceId)
  await withOrgDbContext(orgId, (db) =>
    db.insert(workspaces).values({
      id: workspaceId,
      orgId,
      slug: workspaceId.replaceAll("_", "-"),
      displayName: "Knowledge writer",
      workspaceRepositoryUrl: `https://github.com/example/${workspaceId}.git`,
      desiredDefaultBranch: "main",
    }),
  )
  return workspaceId
}

function run(
  remote: Remote,
  workspaceId: string,
  tip: string,
  options: {
    store?: KnowledgeStore
    root?: string
    /** A branch that is not the default branch, with the tip of `main`. */
    overlay?: { branch: string; defaultTip: string }
  } = {},
) {
  // The hydrate workflow gives the writer its logger.
  return withLogger(createLogger({}), () =>
    projectKnowledgePlane({
      orgId,
      workspaceId,
      remote: { url: remote.url, token: async () => undefined },
      root: options.root ?? "",
      branch: options.overlay?.branch ?? "main",
      defaultTip: options.overlay?.defaultTip ?? null,
      tip,
      store: options.store ?? store,
      observedAt,
    }),
  )
}

type Row = Record<string, unknown>
type Table = (typeof tables)[number]

/** All rows of a Workspace in each content table, as the admin user reads them. */
async function snapshot(workspaceId: string): Promise<Record<Table, Row[]>> {
  const result = {} as Record<Table, Row[]>
  for (const table of tables)
    result[table] = await (
      await admin.query({
        query: `SELECT * EXCEPT (org_id, workspace_id, written_at) FROM ${table}
                WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}
                ORDER BY ALL`,
        query_params: { orgId, workspaceId },
        format: "JSONEachRow",
        clickhouse_settings: { [ORG_SETTING]: orgId },
      })
    ).json<Row>()
  return result
}

/** The head of a Workspace (ADR-071 decision 4). */
async function headOf(workspaceId: string, branch?: string) {
  const head = (await readyKnowledgeHeads(orgId, [workspaceId], branch)).get(
    workspaceId,
  )
  if (!head)
    throw new Error(`The Workspace ${workspaceId} has no head of ${branch}`)
  return head
}

/** The read scope of the head of a branch (absent: the default branch). */
async function viewOf(
  workspaceId: string,
  branch?: string,
): Promise<KnowledgeReadScope> {
  return {
    orgId,
    heads: [{ workspaceId, ...(await headOf(workspaceId, branch)) }],
  }
}

/**
 * The rows that the head of a Workspace shows, in the shape of the tables
 * before ADR-071: the file versions of the tree rows that hold a file, with
 * the times of the tree row. Only the rows of the view count, so a file
 * version of another tree version is not in it.
 */
async function viewRows(workspaceId: string): Promise<Record<Table, Row[]>> {
  const head = await headOf(workspaceId)
  const view = `SELECT doc_key, version, created_at, updated_at, expires_at
    FROM (
      SELECT doc_key, kind, version, created_at, updated_at, expires_at
      FROM trees
      WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}
        AND branch = {branch:String} AND tree_version <= {treeVersion:UInt64}
      ORDER BY doc_key, tree_version DESC LIMIT 1 BY doc_key)
    WHERE kind = 'file'`
  const queries: Record<Table, string> = {
    documents: `SELECT d.* EXCEPT (org_id, workspace_id, written_at, version,
          valid_from, valid_to, created_at, updated_at, expires_at),
        v.created_at AS created_at, v.updated_at AS updated_at,
        v.expires_at AS expires_at
      FROM documents AS d INNER JOIN (${view}) AS v
        ON v.doc_key = d.doc_key AND v.version = d.version
      WHERE d.org_id = {orgId:String} AND d.workspace_id = {workspaceId:String}`,
    chunks: `SELECT c.* EXCEPT (org_id, workspace_id, written_at, version)
      FROM chunks AS c INNER JOIN (${view}) AS v
        ON v.doc_key = c.doc_key AND v.version = c.version
      WHERE c.org_id = {orgId:String} AND c.workspace_id = {workspaceId:String}`,
    relations: "",
    relations_in: "",
    doc_refs: `SELECT r.* EXCEPT (org_id, workspace_id, written_at, version)
      FROM doc_refs AS r INNER JOIN (${view}) AS v
        ON v.doc_key = r.doc_key AND v.version = r.version
      WHERE r.org_id = {orgId:String} AND r.workspace_id = {workspaceId:String}`,
  }
  for (const table of ["relations", "relations_in"] as const)
    queries[table] = `SELECT r.* EXCEPT (org_id, workspace_id, written_at,
        src_version, valid_from, valid_from_introduced),
        if(r.valid_from_introduced, v.created_at, r.valid_from) AS valid_from
      FROM ${table} AS r INNER JOIN (${view}) AS v
        ON v.doc_key = r.src_doc AND v.version = r.src_version
      WHERE r.org_id = {orgId:String} AND r.workspace_id = {workspaceId:String}`
  const result = {} as Record<Table, Row[]>
  for (const table of tables)
    result[table] = await (
      await admin.query({
        query: `SELECT * FROM (${queries[table]}) ORDER BY ALL`,
        query_params: { orgId, workspaceId, ...head },
        format: "JSONEachRow",
        clickhouse_settings: { [ORG_SETTING]: orgId },
      })
    ).json<Row>()
  return result
}

/**
 * The chunk counts of the file rows of the trees and of the documents of
 * `workspaceId`: the stored count and the count of chunk rows of the file
 * version (CTX-1773).
 */
async function chunkCounts(
  workspaceId: string,
): Promise<{ table: string; stored: number; rows: number }[]> {
  const counted = `SELECT doc_key, version, count() AS rows FROM chunks
    WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}
    GROUP BY doc_key, version`
  return (
    await admin.query({
      query: `SELECT 'trees' AS table, t.chunks AS stored, c.rows AS rows
        FROM trees AS t LEFT JOIN (${counted}) AS c USING (doc_key, version)
        WHERE t.org_id = {orgId:String}
          AND t.workspace_id = {workspaceId:String} AND t.kind = 'file'
        UNION ALL
        SELECT 'documents' AS table, d.chunks AS stored, c.rows AS rows
        FROM documents AS d LEFT JOIN (${counted}) AS c USING (doc_key, version)
        WHERE d.org_id = {orgId:String}
          AND d.workspace_id = {workspaceId:String}`,
      query_params: { orgId, workspaceId },
      format: "JSONEachRow",
      clickhouse_settings: { [ORG_SETTING]: orgId },
    })
  ).json<{ table: string; stored: number; rows: number }>()
}

/**
 * The rows that the head shows (`viewRows`), with each key of `workspaceId`
 * written as its path. A Workspace that applied a history keeps a tombstone
 * for each removed file, and a new Workspace has none, so `empty` lists
 * them apart.
 */
async function content(workspaceId: string, paths: string[]) {
  const pathOf = new Map(
    paths.map((path) => [servingIdForKnowledgePath(workspaceId, path), path]),
  )
  const named = (key: unknown) => {
    // A reference key target stays as it is.
    if (String(key).startsWith(REFERENCE_TARGET_PREFIX)) return String(key)
    const path = pathOf.get(String(key))
    if (path === undefined) throw new Error(`No path for the key ${key}`)
    return path
  }
  const rows = await viewRows(workspaceId)
  const result = {} as Record<Table, Row[]>
  for (const table of tables)
    result[table] = rows[table]
      .map((row) => {
        const out: Row = { ...row }
        for (const column of ["doc_key", "src_doc", "dst_doc"])
          if (column in out) out[column] = named(out[column])
        return out
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return {
    ...result,
    /** The paths whose tree row is a tombstone. */
    empty: Object.entries(await statusOf(workspaceId))
      .flatMap(([docKey, status]) =>
        status === "deleted" ? [named(docKey)] : [],
      )
      .sort(),
  }
}

/** A time column of a row (UTC with no zone in JSON), as an ISO time. */
function timeAt(row: Row, column: string): string | null {
  return row[column] === null || row[column] === undefined
    ? null
    : new Date(`${String(row[column])}Z`).toISOString()
}

/** A time column of each document with content, by path. */
function timesOf(
  rows: Awaited<ReturnType<typeof content>>,
  column: "created_at" | "updated_at" | "expires_at",
) {
  return Object.fromEntries(
    rows.documents.map((row) => [String(row.doc_key), timeAt(row, column)]),
  )
}

/**
 * The status of each document of the head, and each relation target with
 * no row as `missing` (ADR-071 decision 5).
 */
async function statusOf(
  workspaceId: string,
  branch?: string,
): Promise<Record<string, string>> {
  const rows = await store.listDocumentStatuses(
    await viewOf(workspaceId, branch),
  )
  return Object.fromEntries(rows.map((row) => [row.docKey, row.status]))
}

/**
 * A document of the head, with the chunks of its file version in order and
 * the relations that point at it.
 */
async function readOne(workspaceId: string, docKey: string, branch?: string) {
  const scope = await viewOf(workspaceId, branch)
  const ref = { workspaceId, docKey }
  const [found] = await store.readDocuments(scope, [ref])
  if (!found) return null
  const [evidence] = await store.readEvidence(
    scope,
    [ref],
    Array.from({ length: textEmbeddingConfig.dimensions }, () => 1),
    1000,
  )
  return {
    document: found.document,
    chunks: [...(evidence?.chunks ?? [])]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(({ distance: _distance, ...chunk }) => chunk),
    incoming: (await store.readFrontier(scope, [ref]))
      .filter((row) => row.direction === "in")
      .map((row) => row.relation),
  }
}

const key = (workspaceId: string, path: string) =>
  servingIdForKnowledgePath(workspaceId, path)

/** A PNG header (400 × 300 px), then `seed`, so that each seed gives other bytes. */
const png = (seed: string) => {
  const header = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
  header.writeUInt32BE(13, 8)
  header.write("IHDR", 12, "ascii")
  header.writeUInt32BE(400, 16)
  header.writeUInt32BE(300, 20)
  return Buffer.concat([header, Buffer.from(seed)])
}

/** A JPEG header (400 × 300 px): a JFIF segment, then the frame size. */
const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01,
  0x2c, 0x01, 0x90, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9,
])

/** A Linear issue mirror file, as the Linear sync writes it. */
function linearIssue(identifier: string, description = "") {
  return renderLinearIssue({
    id: `issue-${identifier}`,
    identifier,
    title: `Issue ${identifier}`,
    url: `https://linear.app/acme/issue/${identifier}/issue`,
    priorityLabel: "No priority",
    teamKey: identifier.split("-")[0] ?? "",
    labels: [],
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    completedAt: null,
    canceledAt: null,
    comments: [],
    attachments: [],
    description,
  })
}

const MERGED_AT = "2026-09-01T10:00:00.000Z"

/** A merged pull request mirror file of acme/shop, as the GitHub sync writes it. */
function mergedPull(
  number: number,
  body: string,
  files: string[] = [],
  createdAt = "2026-08-30T10:00:00Z",
) {
  return renderGithubPullRequest({
    id: number,
    number,
    repository: "acme/shop",
    url: `https://github.com/acme/shop/pull/${number}`,
    title: `Change ${number}`,
    body,
    state: "closed",
    merged: true,
    mergedAt: MERGED_AT,
    draft: false,
    author: { login: "dev", type: "human" },
    base: { ref: "main", sha: "a".repeat(40) },
    head: { ref: "change", sha: "b".repeat(40) },
    reviewDecision: null,
    labels: [],
    requestedReviewers: [],
    createdAt,
    updatedAt: MERGED_AT,
    files: files.map((path) => ({ path, status: "modified" as const })),
    reviews: [],
    comments: [],
    requiredChecks: [],
  })
}

/** The GitHub source file of acme/shop (ADR-050). */
const SHOP_SOURCE = {
  path: "sources/github/acme/shop.md",
  content:
    "---\nprovider: github\nconnection: con_github1\nrepository: acme/shop\n---\n",
}

/** A unit that the extract wrote for acme/shop: a package or the Repository. */
function shopUnit(kind: string, root?: string) {
  return `---\n${stringify({
    kind,
    generated_by: "ctxpipe-extract",
    sources: [SHOP_SOURCE.path],
    ...(root === undefined ? {} : { root }),
  })}---\n# ${kind}\n`
}

const historyIssue = linearIssue("ENG-1")
const historyPull = mergedPull(42, "Fixes ENG-1.", ["apps/api/src/checkout.ts"])

/** A real history: each commit exercises one rule of ADR-067. */
async function writeHistory(remote: Remote): Promise<string[]> {
  const shas: string[] = []
  // A link to a file that does not exist yet, an image, a source claim
  // (no source file), and a file that is not knowledge.
  shas.push(
    await remote.commit({
      "a.md": [
        "---",
        "title: Alpha",
        "sources:",
        "  - sources/repo.md",
        "---",
        "# Alpha",
        "See [B](b.md) and ![diagram](img/d.png).",
      ].join("\n"),
      "notes/c.md": "# Gamma\n\nSee ![d](../img/d.png) and [alpha](../a.md).\n",
      "img/d.png": png("one"),
      // An image that no file shows, and an image that a later commit removes.
      "img/unused.png": png("unused"),
      "img/old.png": png("old"),
      "AGENTS.md": "# Agents\n",
      // A merged pull request that names a Linear issue and changes a
      // package: neither target file exists yet.
      [historyPull.path]: historyPull.content,
      [SHOP_SOURCE.path]: SHOP_SOURCE.content,
    }),
  )
  // The link target appears; the image bytes change. The reference key
  // targets appear in a delta, with no change to the pull request file.
  shas.push(
    await remote.commit({
      "b.md": "# Beta\n\nBack to [alpha](a.md).\n",
      "img/d.png": png("two"),
      [historyIssue.path]: historyIssue.content,
      "knowledge/services/api.md": shopUnit("Service", "apps/api"),
    }),
  )
  // A file that does not parse, and a change of a file.
  shas.push(
    await remote.commit({
      "e.md": "---\ntitle: broken\n",
      "notes/c.md": "# Gamma\n\nNow without the image. See [alpha](../a.md).\n",
      "img/old.png": null,
    }),
  )
  // The broken file is fixed; a rename (a removal and an addition).
  shas.push(
    await remote.commit({
      "e.md": "---\ntitle: Epsilon\n---\n# Epsilon\n\nSee [g](g.md).\n",
      "f.md": "# Phi\n",
    }),
  )
  remote.git("mv", "f.md", "g.md")
  shas.push(await remote.commit({}))
  // A submodule gitlink is not a regular file.
  remote.git(
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${shas[0]},vendor/lib`,
  )
  shas.push(await remote.commit({}))
  // A removed file whose document other files point at.
  shas.push(await remote.commit({ "b.md": null }))
  return shas
}

const historyPaths = [
  historyIssue.path,
  historyPull.path,
  SHOP_SOURCE.path,
  "knowledge/services/api.md",
  "a.md",
  "b.md",
  "notes/c.md",
  "e.md",
  "f.md",
  "g.md",
  "img/d.png",
  "img/unused.png",
  "img/old.png",
  "sources/repo.md",
  "AGENTS.md",
]

describe("projectKnowledgePlane", () => {
  it("applied commit by commit, gives the same tables as a full rebuild at the tip", async () => {
    const remote = await Remote.create()
    try {
      const shas = await writeHistory(remote)
      const tip = shas.at(-1) ?? ""
      const stepwise = await newWorkspace()
      for (const sha of shas) await run(remote, stepwise, sha)
      const rebuilt = await newWorkspace()
      expect(await run(remote, rebuilt, tip)).toMatchObject({
        mode: "full",
        fullReason: "first_run",
      })

      const left = await content(stepwise, historyPaths)
      const right = await content(rebuilt, historyPaths)
      expect(left.documents.map((row) => row.doc_key).sort()).toEqual(
        [
          "a.md",
          "e.md",
          "g.md",
          "img/d.png",
          "img/unused.png",
          "notes/c.md",
          historyIssue.path,
          historyPull.path,
          SHOP_SOURCE.path,
          "knowledge/services/api.md",
        ].sort(),
      )
      // The keys of the mirror and package files, and the key relations of
      // the pull request.
      expect(left.doc_refs).toEqual(
        expect.arrayContaining([
          { ref_key: "iss:linear:ENG-1", doc_key: historyIssue.path },
          {
            ref_key: "changed:https://github.com/acme/shop#apps/api",
            doc_key: "knowledge/services/api.md",
          },
        ]),
      )
      expect(
        left.relations
          .filter((row) => row.src_doc === historyPull.path)
          .map((row) => [row.predicate, row.dst_doc]),
      ).toEqual(
        expect.arrayContaining([
          ["LINKS_TO", "ref:iss:linear:ENG-1"],
          ["CHANGED", "ref:changed:https://github.com/acme/shop#apps/api"],
        ]),
      )
      for (const table of [...tables])
        expect(left[table], table).toEqual(right[table])
      // Each file version and each file row of a tree keeps the count of
      // the chunks of its file version (CTX-1773).
      for (const workspace of [stepwise, rebuilt]) {
        const counts = await chunkCounts(workspace)
        expect(counts.filter((row) => row.stored !== Number(row.rows))).toEqual(
          [],
        )
        expect(counts.some((row) => row.stored > 0)).toBe(true)
      }
      // A document gets the time of the commit that introduced its file. A
      // change of the file keeps it; a rename is a new file. An image gets
      // the Git times of its path too (CTX-1710). A mirror file gets the
      // time of its source (CTX-1516).
      const time = (index: number) => Remote.timeOf(index).toISOString()
      expect(timesOf(right, "created_at")).toEqual({
        "a.md": time(0),
        "notes/c.md": time(0),
        [historyPull.path]: "2026-08-30T10:00:00.000Z",
        [SHOP_SOURCE.path]: time(0),
        [historyIssue.path]: "2026-01-01T00:00:00.000Z",
        "knowledge/services/api.md": time(1),
        "e.md": time(2),
        "g.md": time(4),
        "img/d.png": time(0),
        "img/unused.png": time(0),
      })
      // The image bytes changed in the second commit.
      expect(timesOf(right, "updated_at")).toMatchObject({
        "img/d.png": time(1),
        "img/unused.png": time(0),
        "notes/c.md": time(2),
      })
      // A claim with no time of its own gets the same time.
      expect(
        right.relations
          .filter(
            (row) => row.src_doc === "a.md" && row.predicate === "FROM_SOURCE",
          )
          .map((row) => timeAt(row, "valid_from")),
      ).toEqual([time(0)])
      // A removed file has a tombstone after the history. A link target with
      // no file has no row: it is `missing` when it is read (ADR-071
      // decision 5).
      expect(left.empty).toEqual(["b.md", "f.md", "img/old.png"])
      expect(right.empty).toEqual([])
      expect(await statusOf(rebuilt)).toMatchObject({
        [key(rebuilt, "b.md")]: "missing",
        [key(rebuilt, "sources/repo.md")]: "missing",
      })
      expect(await statusOf(stepwise)).toMatchObject({
        [key(stepwise, "b.md")]: "deleted",
        [key(stepwise, "f.md")]: "deleted",
        [key(stepwise, "img/old.png")]: "deleted",
        [key(stepwise, "sources/repo.md")]: "missing",
      })

      // A full rebuild on top of the history uses the stored file versions:
      // it adds no row to a content table, and the head shows the same rows.
      const before = await snapshot(stepwise)
      const shown = await content(stepwise, historyPaths)
      await withOrgDbContext(orgId, (db) =>
        db
          .delete(knowledgeBranchHeads)
          .where(
            and(
              eq(knowledgeBranchHeads.organizationId, orgId),
              eq(knowledgeBranchHeads.workspaceId, stepwise),
            ),
          ),
      )
      embeddings.requests = 0
      vision.calls = 0
      expect(await run(remote, stepwise, tip)).toMatchObject({ mode: "full" })
      expect(await snapshot(stepwise)).toEqual(before)
      const after = await content(stepwise, historyPaths)
      for (const table of tables)
        expect(after[table], table).toEqual(shown[table])
      expect({ embeddings: embeddings.requests, vision: vision.calls }).toEqual(
        {
          embeddings: 0,
          vision: 0,
        },
      )
    } finally {
      await remote.remove()
    }
  })

  it("a run over several commits, forward or back, gives the times of a full rebuild, also to a file that a commit removed and a later commit added again", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({ "x.md": "# X\n", "y.md": "# Y\n" })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      await remote.commit({ "x.md": null })
      // The tip tree has x.md as at `base`, so the diff does not show it.
      const tip = await remote.commit({
        "x.md": "# X\n",
        "y.md": "# Y changed\n",
      })
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "delta",
      })
      const rebuilt = await newWorkspace()
      await run(remote, rebuilt, tip)

      const paths = ["x.md", "y.md"]
      const left = await content(workspaceId, paths)
      expect(left).toEqual(await content(rebuilt, paths))
      expect(timesOf(left, "created_at")).toEqual({
        "x.md": Remote.timeOf(2).toISOString(),
        "y.md": Remote.timeOf(0).toISOString(),
      })
      // An authored file was updated at its last commit (CTX-1710).
      expect(timesOf(left, "updated_at")).toEqual({
        "x.md": Remote.timeOf(2).toISOString(),
        "y.md": Remote.timeOf(2).toISOString(),
      })

      // The tip goes back to `base`, where x.md has its first introducing
      // commit. The diff shows only y.md.
      expect(await run(remote, workspaceId, base)).toMatchObject({
        mode: "delta",
      })
      const back = await newWorkspace()
      await run(remote, back, base)
      const reset = await content(workspaceId, paths)
      expect(reset).toEqual(await content(back, paths))
      expect(timesOf(reset, "created_at")).toEqual({
        "x.md": Remote.timeOf(0).toISOString(),
        "y.md": Remote.timeOf(0).toISOString(),
      })
      expect(timesOf(reset, "updated_at")).toEqual({
        "x.md": Remote.timeOf(0).toISOString(),
        "y.md": Remote.timeOf(0).toISOString(),
      })
    } finally {
      await remote.remove()
    }
  })

  it("a file that ends in .MD or .Md is a knowledge file, parsed and linked as .md (CTX-1730)", async () => {
    const remote = await Remote.create()
    try {
      const tip = await remote.commit({
        "upper.MD": "# Upper\n\nSee [mixed](mixed.Md).\n",
        "mixed.Md": "# Mixed\n",
        "Agents.MD": "# Instructions\n",
        "repositories/api.MD": "# A linked repository\n",
      })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, tip)
      // Agent instructions and a linked repository declaration are not
      // knowledge files in any case, so they have no document.
      const paths = ["upper.MD", "mixed.Md", "Agents.MD", "repositories/api.MD"]
      const rows = await content(workspaceId, paths)
      expect(rows.documents.map((row) => row.doc_key).sort()).toEqual([
        "mixed.Md",
        "upper.MD",
      ])
      expect(
        rows.relations.map((row) => [row.src_doc, row.dst_doc]),
      ).toContainEqual(["upper.MD", "mixed.Md"])
    } finally {
      await remote.remove()
    }
  })

  it("an authored file that a merge changes was updated at the merge, in a delta and in a full rebuild (CTX-1710)", async () => {
    const remote = await Remote.create()
    try {
      await remote.commit({ "a.md": "# A\n\nOne.\n", "b.md": "# B\n" })
      remote.git("checkout", "-q", "-b", "side")
      await remote.commit({ "a.md": "# A\n\nSide.\n" })
      remote.git("checkout", "-q", "main")
      const base = await remote.commit({ "a.md": "# A\n\nMain.\n" })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      // The merge conflicts on a.md. Its resolution is content that no
      // other commit has, so only the merge changed it.
      try {
        remote.git("merge", "-q", "--no-ff", "side", "-m", "merge")
      } catch {
        // The conflict stops the merge; the next commit resolves it.
      }
      const tip = await remote.commit({ "a.md": "# A\n\nBoth.\n" })
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "delta",
      })
      const rebuilt = await newWorkspace()
      await run(remote, rebuilt, tip)
      const paths = ["a.md", "b.md"]
      const delta = await content(workspaceId, paths)
      expect(delta).toEqual(await content(rebuilt, paths))
      expect(timesOf(delta, "updated_at")).toEqual({
        "a.md": Remote.timeOf(3).toISOString(),
        "b.md": Remote.timeOf(0).toISOString(),
      })
    } finally {
      await remote.remove()
    }
  })

  it("after a crash at each write statement, a retry gives the same tables, also when a later commit changes a file back", async () => {
    /** A Workspace at the base commit, and the commits after it. */
    const issue = linearIssue("ENG-7")
    const scenario = async (remote: Remote) => {
      const aOne = "# Alpha\n\nSee [b](b.md).\n"
      const base = await remote.commit({
        "a.md": aOne,
        "b.md": "# Beta\n",
        "img/d.png": png("one"),
        "c.md": "# Gamma\n\n![d](img/d.png)\n",
        [issue.path]: issue.content,
      })
      // The failed run changes each kind of row.
      const failedTip = await remote.commit({
        "a.md": "# Alpha two\n\nSee [x](x.md).\n",
        "b.md": null,
        "img/d.png": png("two"),
        "n.md": "# New\n\nSee [a](a.md).\n",
        [issue.path]: linearIssue("ENG-7", "Changed").content,
      })
      // The next commit changes a.md and the image back.
      const tip = await remote.commit({
        "a.md": aOne,
        "img/d.png": png("one"),
      })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      return { base, failedTip, tip, workspaceId }
    }
    /** The statuses that the head of `base` shows. */
    let baseStatus: Record<string, string> = {}
    const writes = /^(INSERT|DELETE)/

    // Count the INSERTs and DELETEs of the failed run.
    const counted = await Remote.create()
    try {
      const { failedTip, workspaceId } = await scenario(counted)
      Object.assign(fault, { match: writes, failAt: 0, statements: 0 })
      await run(counted, workspaceId, failedTip)
    } finally {
      await counted.remove()
    }
    const statements = fault.statements
    expect(statements).toBeGreaterThan(5)

    // The embedding request, then each write statement: before ClickHouse
    // gets it, and after ClickHouse applied it.
    const points = [
      { at: 0, after: false },
      ...Array.from({ length: statements }, (_, index) => [
        { at: index + 1, after: false },
        { at: index + 1, after: true },
      ]).flat(),
    ]
    for (const { at, after } of points) {
      const remote = await Remote.create()
      try {
        const { base, failedTip, tip, workspaceId } = await scenario(remote)
        // The keys hold the Workspace id, so each scenario has its own.
        baseStatus = await statusOf(workspaceId)
        if (at === 0) embeddings.failAt = embeddings.requests + 1
        else Object.assign(fault, { match: writes, failAt: at, after })
        Object.assign(fault, { statements: 0, deletes: 0 })
        const crashed = await run(remote, workspaceId, failedTip).then(
          () => false,
          () => true,
        )
        embeddings.failAt = 0
        fault.failAt = 0
        const point =
          at === 0
            ? "the embedding request"
            : `write ${at} of ${statements}, ${after ? "after" : "before"} it`
        expect(crashed, point).toBe(true)
        // The failed run reports the DELETEs that ClickHouse applied.
        expect(
          spans.spanNamed("knowledge.projection.apply")?.attributes,
          point,
        ).toMatchObject({
          "ctxpipe.knowledge.outcome": "failed",
          "ctxpipe.knowledge.mutations": fault.deletes,
        })
        expect(await getKnowledgeState({ orgId, workspaceId })).toMatchObject({
          lastSha: base,
          treeVersion: 1,
          runStatus: "failed",
        })
        // A read sees the tree of `base`: the head did not move.
        expect(await statusOf(workspaceId), point).toEqual(baseStatus)

        expect(await run(remote, workspaceId, tip)).toMatchObject({
          mode: "delta",
        })
        expect(await getKnowledgeState({ orgId, workspaceId })).toMatchObject({
          lastSha: tip,
          treeVersion: 2,
          runStatus: "completed",
        })
        const rebuilt = await newWorkspace()
        await run(remote, rebuilt, tip)
        const paths = [
          "a.md",
          "b.md",
          "c.md",
          issue.path,
          "n.md",
          "x.md",
          "img/d.png",
        ]
        const left = await content(workspaceId, paths)
        const right = await content(rebuilt, paths)
        for (const table of [...tables])
          expect(left[table], `${point}, ${table}`).toEqual(right[table])
        // The file of b.md is gone: its key has a tombstone.
        expect(
          (await statusOf(workspaceId))[key(workspaceId, "b.md")],
          point,
        ).toBe("deleted")
      } finally {
        await remote.remove()
      }
    }
  }, 600_000)

  it("a run of 200 changed documents writes new file versions and tree rows, and makes no mutation", async () => {
    const remote = await Remote.create()
    try {
      const files = (version: string) =>
        Object.fromEntries(
          Array.from({ length: 200 }, (_, index) =>
            index < 10
              ? (({ path, content }) => [path, content])(
                  linearIssue(`ENG-${index}`, version),
                )
              : [
                  `doc-${index}.md`,
                  `# Doc ${index} ${version}\n\nSee [next](doc-${index + 1}.md).\n`,
                ],
          ),
        )
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, await remote.commit(files("one")))
      const tip = await remote.commit(files("two"))

      // ClickHouse lists each mutation, with the Workspace in its command.
      const mutations = async () =>
        (
          await (
            await admin.query({
              query: `SELECT count() AS count FROM system.mutations
                      WHERE database = currentDatabase()
                        AND position(command, {workspaceId:String}) > 0`,
              query_params: { workspaceId },
              format: "JSONEachRow",
            })
          ).json<{ count: string }>()
        )[0]?.count
      const before = await mutations()
      spans.reset()
      fault.writes = []
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "delta",
        documentsChanged: 200,
      })
      expect(await mutations()).toBe(before)
      // The tree rows go in one INSERT, the last write of the run, so that
      // their time is the time of the new head (ADR-071 decision 10).
      expect(fault.writes.filter((write) => write.includes("trees"))).toEqual([
        "INSERT INTO trees",
      ])
      expect(fault.writes.at(-1)).toBe("INSERT INTO trees")
      expect(
        spans.spanNamed("knowledge.projection.apply")?.attributes,
      ).toMatchObject({
        "ctxpipe.knowledge.outcome": "completed",
        "ctxpipe.knowledge.mutations": 0,
      })
    } finally {
      await remote.remove()
    }
  })

  it("a run that stopped after its tree rows shows nothing of them, and the retry deletes them with one DELETE", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const base = await remote.commit({
        "a.md": "# Alpha\n\nSee [b](b.md) and ![e](img/e.png).\n",
        "b.md": "# Beta\n",
        "img/e.png": png("e"),
      })
      await run(remote, workspaceId, base)
      const before = await statusOf(workspaceId)
      const tip = await remote.commit({
        "a.md": "# Alpha two\n",
        "b.md": null,
        "img/e.png": null,
      })
      // The worker dies after ClickHouse stored the tree rows, before the
      // head moves.
      Object.assign(fault, {
        match: /INSERT INTO trees/,
        failAt: 1,
        after: true,
        statements: 0,
      })
      await expect(run(remote, workspaceId, tip)).rejects.toThrow(
        "the worker crashed",
      )
      fault.failAt = 0
      expect(await statusOf(workspaceId)).toEqual(before)
      expect(
        (await readOne(workspaceId, key(workspaceId, "a.md")))?.document.title,
      ).toBe("Alpha")

      spans.reset()
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "delta",
      })
      expect(
        spans.spanNamed("knowledge.projection.apply")?.attributes,
      ).toMatchObject({ "ctxpipe.knowledge.mutations": 1 })
      expect(await statusOf(workspaceId)).toEqual({
        [key(workspaceId, "a.md")]: "active",
        [key(workspaceId, "b.md")]: "deleted",
        [key(workspaceId, "img/e.png")]: "deleted",
      })
      const tombstone = await readOne(workspaceId, key(workspaceId, "b.md"))
      expect(tombstone?.document).toMatchObject({
        title: "Beta",
        path: "b.md",
        deletedAt: observedAt,
      })
      // a.md does not link to b.md any more.
      expect(tombstone?.incoming).toEqual([])
    } finally {
      await remote.remove()
    }
  })

  it("a full rebuild after a missing commit makes the documents of removed files tombstones", async () => {
    const remote = await Remote.create()
    try {
      const old = await remote.commit({
        "a.md": "# Alpha\n",
        "b.md": "# Beta\n",
      })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, old)
      expect(await statusOf(workspaceId)).toEqual({
        [key(workspaceId, "a.md")]: "active",
        [key(workspaceId, "b.md")]: "active",
      })

      // A force-push to a new history, then a Git GC: `last_sha` is gone.
      remote.git("checkout", "-q", "--orphan", "rewritten")
      remote.git("rm", "-q", "-r", "--cached", ".")
      const tip = await remote.commit({ "a.md": "# Alpha rewritten\n" })
      remote.git("branch", "-D", "main")
      remote.git("reflog", "expire", "--expire=now", "--all")
      remote.git("gc", "-q", "--prune=now")
      expect(() => remote.git("cat-file", "-e", old)).toThrow()

      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "full",
        fullReason: "missing_commit",
      })
      expect(await statusOf(workspaceId)).toEqual({
        [key(workspaceId, "a.md")]: "active",
        [key(workspaceId, "b.md")]: "deleted",
      })
      expect(
        (await readOne(workspaceId, key(workspaceId, "b.md")))?.document,
      ).toMatchObject({ title: "Beta", deletedAt: observedAt })
    } finally {
      await remote.remove()
    }
  })

  it("moves documents and the run state through the status lifecycle", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const scope = { orgId, workspaceId }
      const b = key(workspaceId, "b.md")
      const e = key(workspaceId, "e.md")

      // missing: a link target that Git does not have.
      const one = await remote.commit({
        "a.md": "# Alpha\n\nSee [b](b.md).\n",
        "e.md": "---\ntitle: broken\n",
      })
      expect(await run(remote, workspaceId, one)).toMatchObject({
        mode: "full",
        failedCount: 1,
      })
      expect(await statusOf(workspaceId)).toMatchObject({
        [b]: "missing",
        [e]: "failed",
      })
      expect((await readOne(workspaceId, e))?.document.error).toBe("malformed")
      expect(await getKnowledgeState(scope)).toMatchObject({
        lastSha: one,
        runStatus: "completed",
        failedCount: 1,
      })
      // A run at the same tip does nothing.
      expect(await run(remote, workspaceId, one)).toEqual({ mode: "current" })

      // missing → active, failed → active.
      const two = await remote.commit({
        "b.md": "# Beta\n",
        "e.md": "# Epsilon\n",
      })
      expect(await run(remote, workspaceId, two)).toMatchObject({
        mode: "delta",
        failedCount: 0,
      })
      expect(await statusOf(workspaceId)).toMatchObject({
        [b]: "active",
        [e]: "active",
      })

      // active → deleted: the relation of a.md stays.
      const three = await remote.commit({ "b.md": null })
      await run(remote, workspaceId, three)
      const tombstone = await readOne(workspaceId, b)
      expect(tombstone?.document).toMatchObject({
        status: "deleted",
        title: "Beta",
        deletedAt: observedAt,
      })
      expect(tombstone?.incoming.map((relation) => relation.srcDoc)).toEqual([
        key(workspaceId, "a.md"),
      ])

      // A failed run: the state keeps `last_sha` and the head.
      const four = await remote.commit({ "b.md": "# Beta again\n" })
      embeddings.failAt = embeddings.requests + 1
      await expect(run(remote, workspaceId, four)).rejects.toThrow(
        /Embedding request failed: HTTP 401/,
      )
      expect(await getKnowledgeState(scope)).toMatchObject({
        lastSha: three,
        treeVersion: 3,
        runStatus: "failed",
      })

      // deleted → active, and the relation of a.md works at once.
      await run(remote, workspaceId, four)
      const back = await readOne(workspaceId, b)
      expect(back?.document).toMatchObject({
        status: "active",
        deletedAt: null,
        title: "Beta again",
      })
      expect(back?.incoming).toHaveLength(1)
      expect(await getKnowledgeState(scope)).toMatchObject({
        lastSha: four,
        treeVersion: 4,
        runStatus: "completed",
      })
    } finally {
      await remote.remove()
    }
  })

  it("sends the text chunks to the embedding model in batches", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      // One chunk of about 1900 bytes for each file: more bytes than one
      // request takes (`maxBatchBytes`).
      const files = Object.fromEntries(
        Array.from({ length: 160 }, (_, index) => [
          `notes/n${String(index).padStart(3, "0")}.md`,
          `# Note ${index}\n\nText of note ${index}. ${"Some words of the note. ".repeat(80)}\n`,
        ]),
      )
      await run(remote, workspaceId, await remote.commit(files))
      // The chunks of the whole write group go to the client in one call,
      // so the first request fills to `maxBatchBytes`. Two requests are in
      // flight together, so their order is not fixed.
      const bytes = (inputs: string[]) =>
        inputs.reduce((sum, input) => sum + Buffer.byteLength(input), 0)
      const [full, rest] = [...embeddings.inputs].sort(
        (a, b) => b.length - a.length,
      )
      expect(embeddings.inputs).toHaveLength(2)
      expect(embeddings.inputs.flat()).toHaveLength(160)
      expect(bytes(full ?? [])).toBeLessThanOrEqual(
        textEmbeddingConfig.maxBatchBytes,
      )
      expect(
        bytes(full ?? []) + bytes((rest ?? []).slice(0, 1)),
      ).toBeGreaterThan(textEmbeddingConfig.maxBatchBytes)
      // Each input is the chunk text after its context line.
      expect(embeddings.inputs.flat()).toContainEqual(
        expect.stringMatching(/^Note 7\n\n[^]*Text of note 7\./),
      )
    } finally {
      await remote.remove()
    }
  })

  it("scrubs a file before the chunker cuts it: a private key across a chunk boundary goes to no model and to no row", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      // A made-up 4096-bit key (about 3.2 KB) in one long section, longer
      // than a chunk.
      const pem = madeUpPrivateKey(4096)
      const path = "notes/setup.md"
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [path]: `# Setup\n\n${"The deploy key. ".repeat(80)}\n${pem}\n`,
        }),
      )
      const rows = await content(workspaceId, [path])
      const sent = JSON.stringify(embeddings.inputs)
      const stored = JSON.stringify(rows.chunks)
      // Unscrubbed, the chunker (at most 2,048 characters) would cut the key.
      expect(pem.length).toBeGreaterThan(2048)
      for (const line of pem.split("\n").slice(1, -1)) {
        expect(sent).not.toContain(line)
        expect(stored).not.toContain(line)
      }
      expect(stored).toContain("[REDACTED:betterleaks.private-key]")
    } finally {
      await remote.remove()
    }
  })

  it("scrubs the text of an image before the chunker cuts it: a private key in the labels of an SVG goes to no model and to no row", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const pem = madeUpPrivateKey(4096)
      // One label for each line of the key.
      const labels = pem
        .split("\n")
        .map((line, at) => `<text x="0" y="${10 + at * 12}">${line}</text>`)
        .join("")
      const path = "diagrams/keys.svg"
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [path]: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1000">${labels}</svg>`,
        }),
      )
      const rows = await content(workspaceId, [path])
      const sent = JSON.stringify(embeddings.inputs)
      const stored = JSON.stringify(rows)
      expect(pem.length).toBeGreaterThan(2048)
      for (const line of pem.split("\n").slice(1, -1)) {
        expect(sent).not.toContain(line)
        expect(stored).not.toContain(line)
      }
      expect(stored).toContain("[REDACTED:betterleaks.private-key]")
    } finally {
      await remote.remove()
    }
  })

  it("turns each image into text through the vision model and each document through the converter, gives a failed document to a file that nothing can read, and reads only the root folder", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const pdf = await readFile(
        fileURLToPath(
          new URL("./fixtures/convert/sample.pdf", import.meta.url),
        ),
      )
      const logoSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><text x="2" y="15">Logo label</text></svg>'
      const files = {
        "docs/a.md":
          "# Alpha\n\n![d](img/d.png) ![Logo](logo.svg) ![Photo](p.jpg) ![Fake](fake.png)\n",
        "docs/img/d.png": png("one"),
        "docs/img/same.png": png("one"),
        "docs/logo.svg": logoSvg,
        // One blob under two paths of each type: one conversion, two rows.
        "docs/copy/logo.svg": logoSvg,
        "docs/copy/runbook.pdf": pdf,
        "docs/p.jpg": jpeg,
        // Text in a PNG file: the model refuses it.
        "docs/fake.png": "This is text, not a PNG.",
        "docs/runbook.pdf": pdf,
        "docs/old.doc": "A binary Word file.",
        // Not a document: no row.
        "docs/config.json": "{}",
        "outside.md": "# Outside\n",
        "outside.png": png("outside"),
      }
      const tip = await remote.commit(files)
      expect(
        await run(remote, workspaceId, tip, { root: "docs" }),
      ).toMatchObject({ mode: "full", failedCount: 2 })
      const image = await readOne(workspaceId, key(workspaceId, "img/d.png"))
      expect(image?.document).toMatchObject({
        kind: "image",
        status: "active",
        path: "img/d.png",
        mime: "image/png",
      })
      expect(image?.chunks.map((chunk) => chunk.text).join("\n")).toMatch(
        /A diagram [0-9a-f]{8}\.[\s\S]*flowchart LR[\s\S]*-->\|"SQL"\|/,
      )
      // The SVG goes to the model as the PNG of the converter, and its
      // labels are part of its text.
      const logo = await readOne(workspaceId, key(workspaceId, "logo.svg"))
      expect(logo?.document).toMatchObject({
        kind: "image",
        mime: "image/svg+xml",
      })
      expect(logo?.chunks.map((chunk) => chunk.text).join("\n")).toContain(
        "Labels in the file:\nLogo label",
      )
      expect(
        (
          await readOne(workspaceId, key(workspaceId, "copy/logo.svg"))
        )?.chunks.map((chunk) => chunk.text),
      ).toEqual(logo?.chunks.map((chunk) => chunk.text))
      const runbook = await readOne(
        workspaceId,
        key(workspaceId, "runbook.pdf"),
      )
      expect(runbook?.document).toMatchObject({
        kind: "document",
        mime: "application/pdf",
      })
      expect(runbook?.chunks.map((chunk) => chunk.text).join("\n")).toContain(
        "rotate the signing key",
      )
      expect(
        (
          await readOne(workspaceId, key(workspaceId, "copy/runbook.pdf"))
        )?.chunks.map((chunk) => chunk.text),
      ).toEqual(runbook?.chunks.map((chunk) => chunk.text))
      expect(
        (await readOne(workspaceId, key(workspaceId, "fake.png")))?.document,
      ).toMatchObject({
        status: "failed",
        error: "The vision model answered 400.",
      })
      expect(
        (await readOne(workspaceId, key(workspaceId, "old.doc")))?.document,
      ).toMatchObject({
        status: "failed",
        error: "No converter takes .doc files.",
      })
      // The alt text of the reference is on its relation.
      expect(
        image?.incoming.map(({ predicate, altText }) => ({
          predicate,
          altText,
        })),
      ).toEqual([{ predicate: "EMBEDS_IMAGE", altText: "d" }])
      expect(Object.keys(await statusOf(workspaceId)).sort()).toEqual(
        [
          "a.md",
          "img/d.png",
          "img/same.png",
          "logo.svg",
          "copy/logo.svg",
          "copy/runbook.pdf",
          "p.jpg",
          "fake.png",
          "runbook.pdf",
          "old.doc",
        ]
          .map((path) => key(workspaceId, path))
          .sort(),
      )
      // d.png and same.png have one blob: one call. The two SVG paths: one
      // call. The JPEG and the refused PNG: one call each.
      expect(vision.calls).toBe(4)

      // A full rebuild with new file versions (a new embedding model) reads
      // the image texts from the cache: no vision call for the images that
      // it read, and the same text. The refused image has no cached text.
      const model = textEmbeddingConfig.model
      textEmbeddingConfig.model = "test/other-embedding"
      try {
        vision.calls = 0
        expect(
          await run(remote, workspaceId, tip, { root: "docs" }),
        ).toMatchObject({ mode: "full", fullReason: "projection_version" })
        expect(vision.calls).toBe(1)
        expect(
          (await readOne(workspaceId, key(workspaceId, "img/d.png")))?.chunks,
        ).toEqual(image?.chunks)
      } finally {
        textEmbeddingConfig.model = model
      }
    } finally {
      await remote.remove()
    }
  })
})

/**
 * The frontier read of the file at `path`: each relation as its direction,
 * its predicate, the path of the neighbor (the key of a `missing` key
 * target) and the status of the neighbor.
 */
async function frontierOf(workspaceId: string, path: string) {
  const relations = await store.readFrontier(await viewOf(workspaceId), [
    { workspaceId, docKey: key(workspaceId, path) },
  ])
  return relations
    .map(({ direction, relation, neighbor }) => ({
      direction,
      predicate: relation.predicate,
      neighbor: neighbor?.path || neighbor?.docKey,
      status: neighbor?.status,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

describe("reference keys (CTX-1400)", () => {
  const issue = linearIssue("ENG-1")
  const pull = mergedPull(
    7,
    "Fixes ENG-1. See https://linear.app/acme/issue/ENG-1/issue.",
  )
  /** The relation of the pull request to the issue, from both ends. */
  const resolved = [
    {
      direction: "out",
      predicate: "LINKS_TO",
      neighbor: issue.path,
      status: "active",
    },
  ]

  it("a link from a pull request file to a Linear issue file resolves through the keys of the issue file", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      // A second file that states the same key: the read gives both.
      const copy = { ...issue, path: "linear/teams/OPS/issues/ENG-1.md" }
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [pull.path]: pull.content,
          [issue.path]: issue.content,
          [copy.path]: copy.content,
        }),
      )
      // The identifier and the URL name the same file: one relation.
      expect(await frontierOf(workspaceId, pull.path)).toEqual([
        { ...resolved[0], neighbor: issue.path },
        { ...resolved[0], neighbor: copy.path },
      ])
      expect(await frontierOf(workspaceId, issue.path)).toEqual([
        {
          direction: "in",
          predicate: "LINKS_TO",
          neighbor: pull.path,
          status: "active",
        },
      ])
      const graph = await store.readGraph(await viewOf(workspaceId), 100)
      expect(
        graph.relations
          .filter((relation) => relation.srcDoc === key(workspaceId, pull.path))
          .map((relation) => relation.dstDoc)
          .sort(),
      ).toEqual(
        [key(workspaceId, issue.path), key(workspaceId, copy.path)].sort(),
      )
    } finally {
      await remote.remove()
    }
  })

  it("a bare #N in a GitHub issue links to the pull request N of its repository, and a #N in code or a chat thread links to nothing (CTX-1900)", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const target = mergedPull(7, "Change the checkout.")
      const source = shopIssue({
        number: 5,
        title: "Checkout totals",
        body: "This may depend on elements of #7 and `#8`.",
      })
      const other = mergedPull(8, "Change the cart.")
      const thread = {
        path: "slack/channels/eng--C1/threads/2026/09/1700000000.000100/thread.md",
        content: "# Thread\n\nIs #8 merged?\n",
      }
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [target.path]: target.content,
          [source.path]: source.content,
          [other.path]: other.content,
          [thread.path]: thread.content,
        }),
      )
      expect(await frontierOf(workspaceId, source.path)).toContainEqual({
        direction: "out",
        predicate: "LINKS_TO",
        neighbor: target.path,
        status: "active",
      })
      expect(
        (await frontierOf(workspaceId, other.path)).filter(
          ({ predicate }) => predicate === "LINKS_TO",
        ),
      ).toEqual([])
    } finally {
      await remote.remove()
    }
  })

  it("the first GitLab source gives the unchanged files of its Workspace their GitLab keys, and a merge request resolves to them (ADR-085)", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const plan = {
        path: "docs/plan.md",
        content:
          "# Plan\n\nSee https://gitlab.com/acme/web/-/merge_requests/12.\n",
      }
      await run(
        remote,
        workspaceId,
        await remote.commit({ [plan.path]: plan.content }),
      )
      // The rebuild writes the unchanged file again: an earlier code version
      // can have written it with no GitLab key.
      expect(
        await run(
          remote,
          workspaceId,
          await remote.commit({
            "sources/gitlab/web.md":
              "---\nprovider: gitlab\nconnection: con_gitlab1\nprojects:\n  - acme/web\n---\n",
          }),
        ),
      ).toMatchObject({
        mode: "full",
        fullReason: "sources_config",
        // The source file, and the file that did not change.
        documentsChanged: 2,
      })
      const mergeRequest = gitlabMergeRequestFile("acme/web", {
        iid: "12",
        title: "Change the checkout",
        description: "Closes #7.",
        url: "https://gitlab.com/acme/web/-/merge_requests/12",
        author: "Dev",
        labels: [],
        createdAt: "2026-08-30T10:00:00Z",
        updatedAt: MERGED_AT,
        comments: [],
        moreComments: false,
        mergedAt: MERGED_AT,
        mergedBy: "Dev",
        sourceBranch: "change",
        targetBranch: "main",
        approvedBy: [],
        files: ["src/checkout.ts"],
      })
      const issue = gitlabIssueFile("acme/web", {
        iid: "7",
        title: "Checkout totals",
        description: null,
        url: "https://gitlab.com/acme/web/-/work_items/7",
        author: "Dev",
        labels: [],
        createdAt: "2026-08-30T10:00:00Z",
        updatedAt: MERGED_AT,
        comments: [],
        moreComments: false,
        state: "closed",
        closedAt: MERGED_AT,
      })
      expect(
        await run(
          remote,
          workspaceId,
          await remote.commit({
            [mergeRequest.path]: mergeRequest.content ?? "",
            [issue.path]: issue.content ?? "",
          }),
        ),
      ).toMatchObject({ mode: "delta" })
      const link = {
        direction: "out",
        predicate: "LINKS_TO",
        status: "active",
      }
      expect(await frontierOf(workspaceId, plan.path)).toContainEqual({
        ...link,
        neighbor: mergeRequest.path,
      })
      expect(await frontierOf(workspaceId, mergeRequest.path)).toContainEqual({
        ...link,
        neighbor: issue.path,
      })
    } finally {
      await remote.remove()
    }
  })

  it("a link resolves when the target file comes after the source file, with no change to the source", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({ [pull.path]: pull.content }),
      )
      // A key with no document is a `missing` target, and the store keeps
      // no placeholder row for it.
      expect(await frontierOf(workspaceId, pull.path)).toEqual([
        {
          direction: "out",
          predicate: "LINKS_TO",
          neighbor: "ref:iss:linear:ENG-1",
          status: "missing",
        },
        {
          direction: "out",
          predicate: "LINKS_TO",
          neighbor: "ref:iss:linear:ENG-1@acme",
          status: "missing",
        },
      ])
      expect(Object.keys(await statusOf(workspaceId))).toEqual([
        key(workspaceId, pull.path),
      ])

      const before = await readOne(workspaceId, key(workspaceId, pull.path))
      expect(
        await run(
          remote,
          workspaceId,
          await remote.commit({ [issue.path]: issue.content }),
        ),
      ).toMatchObject({ mode: "delta", documentsChanged: 1 })
      expect(await readOne(workspaceId, key(workspaceId, pull.path))).toEqual(
        before,
      )
      expect(await frontierOf(workspaceId, pull.path)).toEqual(resolved)
    } finally {
      await remote.remove()
    }
  })

  it("when the target file goes away, the link becomes missing", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [pull.path]: pull.content,
          [issue.path]: issue.content,
        }),
      )
      expect(await frontierOf(workspaceId, pull.path)).toEqual(resolved)

      await run(
        remote,
        workspaceId,
        await remote.commit({ [issue.path]: null }),
      )
      expect(await frontierOf(workspaceId, pull.path)).toEqual([
        {
          direction: "out",
          predicate: "LINKS_TO",
          neighbor: "ref:iss:linear:ENG-1",
          status: "missing",
        },
        {
          direction: "out",
          predicate: "LINKS_TO",
          neighbor: "ref:iss:linear:ENG-1@acme",
          status: "missing",
        },
      ])
      // The issue file is a tombstone: its keys resolve no link, as the
      // `missing` neighbors above show.
      expect(
        (await readOne(workspaceId, key(workspaceId, issue.path)))?.document
          .status,
      ).toBe("deleted")
    } finally {
      await remote.remove()
    }
  })

  it("a CHANGED claim of a merged pull request resolves to the package file whose root holds a changed file, and to the Repository file", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const changes = mergedPull(8, "", ["apps/api/src/checkout.ts"])
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [SHOP_SOURCE.path]: SHOP_SOURCE.content,
          "knowledge/services/api.md": shopUnit("Service", "apps/api"),
          "knowledge/apps/web.md": shopUnit("App", "apps/web"),
          "knowledge/codebases/shop.md": shopUnit("Repository"),
          [changes.path]: changes.content,
        }),
      )
      const relations = await store.readFrontier(await viewOf(workspaceId), [
        { workspaceId, docKey: key(workspaceId, changes.path) },
      ])
      expect(
        relations
          .filter(({ relation }) => relation.predicate === "CHANGED")
          .filter(({ neighbor }) => neighbor?.status === "active")
          .map(({ relation, neighbor }) => [
            neighbor?.path,
            relation.validFrom?.toISOString(),
          ])
          .sort(),
      ).toEqual([
        ["knowledge/codebases/shop.md", MERGED_AT],
        ["knowledge/services/api.md", MERGED_AT],
      ])
      expect(
        (await frontierOf(workspaceId, "knowledge/services/api.md")).filter(
          (relation) => relation.direction === "in",
        ),
      ).toEqual([
        {
          direction: "in",
          predicate: "CHANGED",
          neighbor: changes.path,
          status: "active",
        },
      ])
    } finally {
      await remote.remove()
    }
  })
})

describe("Linear issue links by id (CTX-1716)", () => {
  const label = renderLinearEntity({
    directory: "labels",
    type: "issue_label",
    id: "label-uuid-1",
    title: "Bug",
  })
  const parent = linearIssue("ENG-1")
  /** A sub-issue of ENG-1 with the label, a label, a project and a team that have no file. */
  const labeled = (identifier: string) =>
    renderLinearIssue({
      id: `issue-${identifier}`,
      identifier,
      title: `Issue ${identifier}`,
      url: `https://linear.app/acme/issue/${identifier}/issue`,
      priorityLabel: "No priority",
      teamId: "team-uuid-missing",
      projectId: "project-uuid-missing",
      parent: "ENG-1",
      parentId: "issue-ENG-1",
      labels: [
        { id: "label-uuid-1", name: "Bug" },
        { id: "label-uuid-missing", name: "Customer" },
      ],
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
      completedAt: null,
      canceledAt: null,
      comments: [],
      attachments: [],
    })
  const two = labeled("ENG-2")
  const three = labeled("ENG-3")
  const linked = (direction: string, path: string, predicate = "PART_OF") => ({
    direction,
    predicate,
    neighbor: path,
    status: "active",
  })

  it("each issue HAS_LABEL its label and is PART_OF its parent issue, both read from either end, and an id with no file is no relation", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [label.path]: label.content,
          [parent.path]: parent.content,
          [two.path]: two.content,
          [three.path]: three.content,
        }),
      )
      const byPath = (a: { neighbor: string }, b: { neighbor: string }) =>
        a.neighbor.localeCompare(b.neighbor)
      expect(await frontierOf(workspaceId, label.path)).toEqual(
        [
          linked("in", two.path, "HAS_LABEL"),
          linked("in", three.path, "HAS_LABEL"),
        ].sort(byPath),
      )
      expect(await frontierOf(workspaceId, parent.path)).toEqual(
        [linked("in", two.path), linked("in", three.path)].sort(byPath),
      )
      // The label, the project and the team with no file give no `missing`
      // neighbor, no broken link and no relation in the graph view.
      expect(await frontierOf(workspaceId, two.path)).toEqual([
        linked("out", label.path, "HAS_LABEL"),
        linked("out", parent.path),
      ])
      const scope = await viewOf(workspaceId)
      expect(await store.listUnresolvedReferences(scope)).toEqual([])
      expect(
        (await store.readGraph(scope, 1000)).relations
          .filter((relation) => relation.srcDoc === key(workspaceId, two.path))
          .map((relation) => relation.dstDoc)
          .sort(),
      ).toEqual(
        [key(workspaceId, label.path), key(workspaceId, parent.path)].sort(),
      )
    } finally {
      await remote.remove()
    }
  })
})

describe("issue mentions (CTX-1502)", () => {
  /** A unit that the extract wrote for acme/shop, with its name. */
  const named = (kind: string, name: string, root?: string) =>
    `---\n${stringify({
      kind,
      name,
      generated_by: "ctxpipe-extract",
      sources: [SHOP_SOURCE.path],
      ...(root === undefined ? {} : { root }),
    })}---\n# ${name}\n`
  const issue = (number: number, title: string, body: string) =>
    shopIssue({ number, title, body })
  const LIBRARY = "knowledge/libraries/client-lib.md"
  const REPOSITORY = "knowledge/codebases/shop.md"
  const OPERATION = "knowledge/operations/get-order.md"
  const units = {
    [SHOP_SOURCE.path]: SHOP_SOURCE.content,
    [LIBRARY]: named("Library", "client-lib", "packages/client-lib"),
    [REPOSITORY]: named("Repository", "shop"),
    [OPERATION]: named("Operation", "GET /orders/{orderId}"),
  }
  // Each issue names the `shop` repository, so its name is a weak key.
  const stale = issue(
    1,
    "Stale cache",
    "The cache in packages/client-lib/src/cache.ts of `shop` is stale.",
  )
  const total = issue(2, "Wrong total", "GET /orders/{id} of `shop` is wrong.")
  const slow = issue(3, "Slow page", "The `shop` is slow, as NOT-1 says.")
  const renamed = issue(4, "Rename", "The `client-core` has no tests.")
  /** The `MENTIONS` relations of a file, as [direction, neighbor, confidence]. */
  async function mentionsOf(workspaceId: string, path: string) {
    const relations = await store.readFrontier(await viewOf(workspaceId), [
      { workspaceId, docKey: key(workspaceId, path) },
    ])
    return relations
      .filter(({ relation }) => relation.predicate === "MENTIONS")
      .map(({ direction, neighbor, relation }) => ({
        direction,
        neighbor: neighbor.path || neighbor.docKey,
        status: neighbor.status,
        confidence: relation.confidence,
      }))
      .sort((a, b) => a.neighbor.localeCompare(b.neighbor))
  }
  // The weights of a mention with 8 files in the view (the source, three
  // units and four issues): confidence × ln((8 + 1) / (sources + 1)) /
  // ln(8 + 1), calculated by hand.
  const PATH_OF_ONE_FILE = 0.6161 // 0.9, 1 file mentions the key
  const NAME_OF_THREE_FILES = 0.2953 // 0.8, 3 files mention the key

  it("an issue mentions the units that it names, the units link back to it, and a key with no unit is no relation", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          ...units,
          [stale.path]: stale.content,
          [total.path]: total.content,
          [slow.path]: slow.content,
          [renamed.path]: renamed.content,
        }),
      )
      // The library has two keys of this issue: its root, which holds the
      // path, and its name `client-lib`. The relation has the higher
      // confidence, that of the path. The name `shop` of the Repository is
      // in each issue, so its mentions are weak.
      expect(await mentionsOf(workspaceId, stale.path)).toEqual([
        {
          direction: "out",
          neighbor: REPOSITORY,
          status: "active",
          confidence: expect.closeTo(NAME_OF_THREE_FILES, 3),
        },
        {
          direction: "out",
          neighbor: LIBRARY,
          status: "active",
          confidence: expect.closeTo(PATH_OF_ONE_FILE, 3),
        },
      ])
      expect(await mentionsOf(workspaceId, total.path)).toEqual([
        {
          direction: "out",
          neighbor: REPOSITORY,
          status: "active",
          confidence: expect.closeTo(NAME_OF_THREE_FILES, 3),
        },
        {
          direction: "out",
          neighbor: OPERATION,
          status: "active",
          confidence: expect.closeTo(PATH_OF_ONE_FILE, 3),
        },
      ])
      // The file states the confidence of the rule that found the name;
      // the read weighs it by the key (CTX-1720).
      expect(
        (
          await store.readFrontier(await viewOf(workspaceId), [
            { workspaceId, docKey: key(workspaceId, stale.path) },
          ])
        )
          .filter(({ relation }) => relation.predicate === "MENTIONS")
          .map(({ neighbor, statedConfidence }) => [
            neighbor.path,
            statedConfidence,
          ])
          .sort(),
      ).toEqual(
        [
          [REPOSITORY, 0.8],
          [LIBRARY, 0.9],
        ].sort(),
      )
      // The back-links of a unit, for `follow_links` from the unit.
      expect(await mentionsOf(workspaceId, LIBRARY)).toEqual([
        {
          direction: "in",
          neighbor: stale.path,
          status: "active",
          confidence: expect.closeTo(PATH_OF_ONE_FILE, 3),
        },
      ])
      expect(
        (await mentionsOf(workspaceId, REPOSITORY)).map(
          ({ neighbor }) => neighbor,
        ),
      ).toEqual([stale.path, total.path, slow.path].sort())
      // `client-core` names no unit: no `missing` neighbor, no broken link
      // for the maintenance job, and no relation in the graph view.
      expect(await mentionsOf(workspaceId, renamed.path)).toEqual([])
      const scope = await viewOf(workspaceId)
      expect(await store.listUnresolvedReferences(scope)).toEqual([
        {
          srcDoc: key(workspaceId, slow.path),
          dstDoc: `${REFERENCE_TARGET_PREFIX}iss:linear:NOT-1`,
        },
      ])
      expect(
        (await store.readGraph(scope, 1000)).relations.filter(
          (relation) =>
            relation.predicate === "MENTIONS" &&
            relation.dstDoc.startsWith(REFERENCE_TARGET_PREFIX),
        ),
      ).toEqual([])
    } finally {
      await remote.remove()
    }
  })

  it("a new name of a unit moves the mentions to it, with no change to the rows of the issue", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({ ...units, [renamed.path]: renamed.content }),
      )
      const before = await readOne(workspaceId, key(workspaceId, renamed.path))
      expect(
        await run(
          remote,
          workspaceId,
          await remote.commit({
            [LIBRARY]: named("Library", "client-core", "packages/client-lib"),
          }),
        ),
      ).toMatchObject({ mode: "delta", documentsChanged: 1 })
      expect(
        await readOne(workspaceId, key(workspaceId, renamed.path)),
      ).toEqual(before)
      expect(await mentionsOf(workspaceId, renamed.path)).toEqual([
        {
          direction: "out",
          neighbor: LIBRARY,
          status: "active",
          // 0.8 × ln(6 / 2) / ln(6): the source, three units and one issue.
          confidence: expect.closeTo(0.4905, 3),
        },
      ])
    } finally {
      await remote.remove()
    }
  })
})

describe("vector reuse (CTX-1428)", () => {
  const embeddingOf = () =>
    spans.spanNamed("knowledge.projection.apply")?.attributes
  /** The text of each request since the last reset. */
  const sentTexts = () => embeddings.inputs.flat()
  const files = {
    "a.md": "# Alpha\n\nThe first part.\n\n## Two\n\nThe second part.\n",
    "b.md": "# Beta\n\nSee [a](a.md).\n",
    "c.md": "# Gamma\n\n![d](img/d.png)\n",
    "img/d.png": png("one"),
    // The same content in two files: one input.
    "same-1.md": "# Same\n\nThe same text.\n",
    "same-2.md": "# Same\n\nThe same text.\n",
  }
  const paths = [...Object.keys(files), "n.md"]

  it("a full rebuild after a projection version change embeds only new text, and gives the tables of a rebuild with no stored vectors", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, await remote.commit(files))
      const first = sentTexts()
      expect(new Set(first).size).toBe(first.length)
      const inputs =
        Number(embeddingOf()?.["ctxpipe.knowledge.embedding_misses"]) || 0
      // The unique inputs go in one batch.
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.embedding_hits": 0,
        "ctxpipe.knowledge.embedding_requests": 1,
      })
      expect(first).toHaveLength(inputs - 1)

      // A parser change (a new projection version), a changed file and a
      // new file.
      const tip = await remote.commit({
        "b.md": "# Beta\n\nSee [a](a.md) again.\n",
        "n.md": "# New\n\nA new file.\n",
      })
      // The cleanup after the grace times keeps the file versions that the
      // tree uses, so the rebuild below still finds their vectors.
      await withLogger(createLogger({}), () =>
        cleanUpKnowledgePlane({
          orgId,
          workspaceId,
          store,
          now: new Date(Date.now() + 2 * 86_400_000),
        }),
      )
      // A new vision model is a new projection version, so each file gets a
      // new file version (a new variant, the same text), as after a change
      // of the parser. The rebuild reuses the vectors of the earlier file
      // versions by `embedding_key`.
      vi.stubEnv("MODEL_VISION_NAME", "vendor/other-vision")
      embeddings.requests = 0
      embeddings.inputs = []
      spans.reset()
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "full",
        fullReason: "projection_version",
      })
      // Only the text of b.md and n.md goes to the model, in one request.
      expect(embeddings.requests).toBe(1)
      expect(sentTexts()).toHaveLength(2)
      expect(sentTexts()).toEqual(
        expect.arrayContaining([
          expect.stringContaining("again."),
          expect.stringContaining("A new file."),
        ]),
      )
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.embedding_hits": inputs - 1,
        "ctxpipe.knowledge.embedding_misses": 2,
        "ctxpipe.knowledge.embedding_requests": 1,
      })

      // A Workspace with no stored vectors embeds each input.
      embeddings.inputs = []
      const fresh = await newWorkspace()
      await run(remote, fresh, tip)
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.embedding_hits": 0,
      })
      const left = await content(workspaceId, paths)
      const right = await content(fresh, paths)
      for (const table of tables)
        expect(left[table], table).toEqual(right[table])
      expect(left.chunks.length).toBe(inputs + 1)
      expect(left.chunks.every((row) => row.embedding_key !== "")).toBe(true)
      // The tables hold the BFloat16 values, not the vectors of the answers:
      // the equal tables compare stored values.
      const answered = new Set(
        embeddings.inputs
          .flat()
          .map((input) => JSON.stringify(vectorOf(input))),
      )
      expect(answered.size).toBe(inputs)
      expect(
        right.chunks.filter((row) =>
          answered.has(JSON.stringify(row.embedding)),
        ),
      ).toEqual([])
    } finally {
      await remote.remove()
    }
  })

  it("writes at most 2 MiB of files at a time, and a retry after a run that failed after its first writes uses their file versions and embeds only the files of the later write (CTX-1615)", async () => {
    const remote = await Remote.create()
    try {
      // The `.doc` file has no converter, so it costs no model call. Its
      // blob is above 2 MiB, so it is a write alone, between the writes of
      // the Markdown files before it and after it. The 1001 small files
      // before it are one write: the limit is on bytes, not on files.
      const markdown = (prefix: string, length: number) =>
        Array.from({ length }, (_, index) => [
          `${prefix}${String(index).padStart(4, "0")}.md`,
          `# File ${prefix}${index}\n\nThe text of file ${prefix}${index}.\n`,
        ])
      const tip = await remote.commit(
        Object.fromEntries([
          ...markdown("a", 1001),
          ["b.doc", Buffer.alloc(2 * 1024 * 1024 + 1, 1)],
          ...markdown("c", 5),
        ]),
      )
      const workspaceId = await newWorkspace()
      // The first write sends its 1001 short chunks in one request, and the
      // second write sends none. The request of the third write fails the
      // run, after the first two writes are in ClickHouse.
      embeddings.failAt = 2
      fault.writes = []
      await expect(run(remote, workspaceId, tip)).rejects.toThrow("HTTP 401")
      expect(embeddings.requests).toBe(2)
      expect(
        fault.writes.filter((write) => write === "INSERT INTO documents"),
      ).toHaveLength(2)
      expect(await getKnowledgeState({ orgId, workspaceId })).toMatchObject({
        lastSha: null,
        runStatus: "failed",
      })

      embeddings.failAt = 0
      embeddings.requests = 0
      embeddings.inputs = []
      spans.reset()
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "full",
      })
      expect(embeddings.requests).toBe(1)
      expect(sentTexts().sort()).toEqual(
        Array.from({ length: 5 }, (_, index) =>
          expect.stringContaining(`The text of file c${index}.`),
        ),
      )
      // The file versions of the first two writes are stored, so the retry
      // uses them and embeds nothing of them.
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.outcome": "completed",
        "ctxpipe.knowledge.embedding_hits": 0,
        "ctxpipe.knowledge.embedding_misses": 5,
        "ctxpipe.knowledge.embedding_requests": 1,
      })
      expect(await statusOf(workspaceId)).toMatchObject({
        [servingIdForKnowledgePath(workspaceId, "a1000.md")]: "active",
        [servingIdForKnowledgePath(workspaceId, "b.doc")]: "failed",
        [servingIdForKnowledgePath(workspaceId, "c0004.md")]: "active",
      })
      expect(Object.keys(await statusOf(workspaceId))).toHaveLength(1007)
    } finally {
      await remote.remove()
    }
  }, 120_000)

  it("a change of the embedding model embeds each input again", async () => {
    const remote = await Remote.create()
    const model = textEmbeddingConfig.model
    try {
      const workspaceId = await newWorkspace()
      const tip = await remote.commit(files)
      await run(remote, workspaceId, tip)
      const requests = embeddings.requests
      textEmbeddingConfig.model = "test/other-embedding"
      embeddings.requests = 0
      spans.reset()
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "full",
        fullReason: "projection_version",
      })
      expect(embeddings.requests).toBe(requests)
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.embedding_hits": 0,
        "ctxpipe.knowledge.embedding_requests": requests,
      })
    } finally {
      textEmbeddingConfig.model = model
      await remote.remove()
    }
  })

  it("a new section in a document embeds only the new chunk: the key holds no chunk count or position (CTX-2111)", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          "long.md": "# Long\n\n## One\n\nFirst.\n\n## Three\n\nThird.\n",
        }),
      )
      embeddings.inputs = []
      spans.reset()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          "long.md":
            "# Long\n\n## One\n\nFirst.\n\n## Two\n\nSecond.\n\n## Three\n\nThird.\n",
        }),
      )
      expect(sentTexts()).toEqual([expect.stringContaining("Second.")])
      expect(embeddingOf()).toMatchObject({
        "ctxpipe.knowledge.embedding_hits": 2,
        "ctxpipe.knowledge.embedding_misses": 1,
      })
    } finally {
      await remote.remove()
    }
  })
})

describe("branches (ADR-071)", () => {
  /** The title of each document of the view of `branch`, by path. */
  const titles = async (
    workspaceId: string,
    paths: string[],
    branch?: string,
  ) =>
    Object.fromEntries(
      (
        await store.readDocuments(
          await viewOf(workspaceId, branch),
          paths.map((path) => ({
            workspaceId,
            docKey: key(workspaceId, path),
          })),
        )
      ).map(({ document }) => [
        document.path,
        `${document.status}: ${document.title}`,
      ]),
    )
  const overlay = (branch: string, defaultTip: string) => ({
    overlay: { branch, defaultTip },
  })

  it("the view of a branch is the default branch, minus its overlay paths, plus its overlay rows", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({
        "a.md": "# A\n\nSee [d](d.md).\n",
        "b.md": "# B\n",
        "c.md": "# C\n",
        "d.md": "# D\n",
        "e.md": "# E\n",
        "f.md": "# F\n",
      })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      // B changes a.md (it still links d.md), adds n.md, deletes d.md, and
      // changes f.md.
      remote.git("checkout", "-q", "-f", "-b", "feature")
      const branchTip = await remote.commit({
        "a.md": "# A on B\n\nSee [d](d.md).\n",
        "n.md": "# N on B\n",
        "d.md": null,
        "f.md": "# F on B\n",
      })
      // After the fork, main changes b.md and f.md, and deletes c.md.
      remote.git("checkout", "-q", "-f", "main")
      const mainTip = await remote.commit({
        "b.md": "# B newer on main\n",
        "c.md": null,
        "f.md": "# F on main\n",
      })
      await run(remote, workspaceId, mainTip)
      embeddings.inputs = []
      expect(
        await run(remote, workspaceId, branchTip, overlay("feature", mainTip)),
      ).toMatchObject({ mode: "overlay" })
      // Only the content that no branch had goes to the model.
      expect(embeddings.inputs.flat().sort()).toEqual([
        expect.stringContaining("A on B"),
        expect.stringContaining("F on B"),
        expect.stringContaining("N on B"),
      ])

      const paths = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md", "n.md"]
      expect(await titles(workspaceId, paths, "feature")).toEqual({
        // A file that B changed, and a file that both changed: B wins.
        "a.md": "active: A on B",
        "f.md": "active: F on B",
        // A file that B added.
        "n.md": "active: N on B",
        // A file that B deleted.
        "d.md": "deleted: D",
        // A file that main changed after B forked.
        "b.md": "active: B newer on main",
        // A file that main deleted and that B did not change.
        "c.md": "deleted: C",
        "e.md": "active: E",
      })
      // The default branch does not see the overlay.
      expect(await titles(workspaceId, paths)).toEqual({
        "a.md": "active: A",
        "b.md": "active: B newer on main",
        "c.md": "deleted: C",
        "d.md": "active: D",
        "e.md": "active: E",
        "f.md": "active: F on main",
      })
      // A relation into the path that B deleted gives a `deleted` neighbor
      // on B, as a tombstone of the default branch does.
      const intoD = await store.readFrontier(
        await viewOf(workspaceId, "feature"),
        [{ workspaceId, docKey: key(workspaceId, "d.md") }],
      )
      expect(
        intoD.map(({ direction, relation, neighbor }) => [
          direction,
          relation.srcDoc,
          neighbor.title,
        ]),
      ).toEqual([["in", key(workspaceId, "a.md"), "A on B"]])
      // Search on B finds B's text and not the deleted file.
      const view = await viewOf(workspaceId, "feature")
      const searched = await store.search(view, {
        vector: vectorOf("x"),
        terms: ["B", "D"],
        chunksPerDocument: 2,
      })
      expect(searched.map((hit) => hit.document.path)).not.toContain("d.md")
      expect(searched.map((hit) => hit.document.path)).toContain("n.md")
    } finally {
      await remote.remove()
    }
  })

  it("a revert leaves the overlay, a merge of main moves the merge base, and a merge into main makes no new model call", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({ "x.md": "# X\n", "y.md": "# Y\n" })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      remote.git("checkout", "-q", "-f", "-b", "feature")
      const changed = await remote.commit({ "x.md": "# X on B\n" })
      await run(remote, workspaceId, changed, overlay("feature", base))
      expect(await titles(workspaceId, ["x.md"], "feature")).toEqual({
        "x.md": "active: X on B",
      })
      // B changes x.md back: the path leaves the overlay (an inherit row).
      const reverted = await remote.commit({ "x.md": "# X\n" })
      await run(remote, workspaceId, reverted, overlay("feature", base))
      // The cleanup after the grace times removes the file version that B
      // does not use any more: the inherit row holds none.
      const titlesStored = async () =>
        (
          await (
            await admin.query({
              query: `SELECT title FROM documents
                      WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}
                      ORDER BY title`,
              query_params: { orgId, workspaceId },
              format: "JSONEachRow",
              clickhouse_settings: { [ORG_SETTING]: orgId },
            })
          ).json<{ title: string }>()
        ).map((row) => row.title)
      expect(await titlesStored()).toContain("X on B")
      await withLogger(createLogger({}), () =>
        cleanUpKnowledgePlane({
          orgId,
          workspaceId,
          store,
          now: new Date(Date.now() + 2 * 86_400_000),
        }),
      )
      expect(await titlesStored()).not.toContain("X on B")
      // Main then changes x.md: B shows the newer file of main.
      remote.git("checkout", "-q", "-f", "main")
      const mainTip = await remote.commit({
        "x.md": "# X newer on main\n",
        "y.md": "# Y newer on main\n",
      })
      await run(remote, workspaceId, mainTip)
      expect(await titles(workspaceId, ["x.md", "y.md"], "feature")).toEqual({
        "x.md": "active: X newer on main",
        "y.md": "active: Y newer on main",
      })

      // B adds z.md and merges main: the merge base is the tip of main.
      remote.git("checkout", "-q", "-f", "feature")
      await remote.commit({ "z.md": "# Z on B\n" })
      remote.git("merge", "-q", "--no-edit", "main")
      const merged = remote.git("rev-parse", "HEAD")
      expect(
        await run(remote, workspaceId, merged, overlay("feature", mainTip)),
      ).toMatchObject({ mode: "overlay" })
      expect(await statusOf(workspaceId, "feature")).toEqual({
        ...(await statusOf(workspaceId)),
        [key(workspaceId, "z.md")]: "active",
      })

      // Main merges B: the run of main finds the file versions of B, so it
      // makes no model call.
      remote.git("checkout", "-q", "-f", "main")
      remote.git("merge", "-q", "--no-edit", "feature")
      const landed = remote.git("rev-parse", "HEAD")
      embeddings.requests = 0
      vision.calls = 0
      expect(await run(remote, workspaceId, landed)).toMatchObject({
        mode: "delta",
      })
      expect({ embeddings: embeddings.requests, vision: vision.calls }).toEqual(
        {
          embeddings: 0,
          vision: 0,
        },
      )
      expect(await titles(workspaceId, ["z.md"])).toEqual({
        "z.md": "active: Z on B",
      })
    } finally {
      await remote.remove()
    }
  })

  it("a branch run before the first head of the default branch waits; a path that the branch deleted stays deleted when the default branch deletes it and adds it again", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({ "r.md": "# R\n", "s.md": "# S\n" })
      const workspaceId = await newWorkspace()
      // No head of the default branch yet: the branch waits, and its row
      // tells the first run of the default branch to queue it again.
      expect(
        await run(remote, workspaceId, base, overlay("feature", base)),
      ).toEqual({ mode: "waiting" })
      expect(
        (await listBranchHeads({ orgId, workspaceId })).map((row) => [
          row.branch,
          row.runStatus,
          row.lastSha,
        ]),
      ).toEqual([["feature", "waiting", null]])
      await run(remote, workspaceId, base)

      remote.git("checkout", "-q", "-f", "-b", "feature")
      const deleted = await remote.commit({ "r.md": null })
      await run(remote, workspaceId, deleted, overlay("feature", base))
      remote.git("checkout", "-q", "-f", "main")
      await run(remote, workspaceId, await remote.commit({ "r.md": null }))
      const back = await remote.commit({ "r.md": "# R back on main\n" })
      await run(remote, workspaceId, back)
      expect(await titles(workspaceId, ["r.md"])).toEqual({
        "r.md": "active: R back on main",
      })
      expect(await titles(workspaceId, ["r.md"], "feature")).toEqual({
        "r.md": "deleted: R",
      })
    } finally {
      await remote.remove()
    }
  })

  it("a path that the branch deleted gets a tombstone also when the default branch never had a row of it", async () => {
    const remote = await Remote.create()
    try {
      await remote.commit({ "q.md": "# Q\n", "s.md": "# S\n" })
      remote.git("checkout", "-q", "-f", "-b", "feature")
      const branchTip = await remote.commit({ "q.md": null })
      remote.git("checkout", "-q", "-f", "main")
      // The first run of main comes after main deleted q.md: its tree has no
      // row of q.md.
      const mainTip = await remote.commit({ "q.md": null })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, mainTip)
      await run(remote, workspaceId, branchTip, overlay("feature", mainTip))
      expect(await statusOf(workspaceId, "feature")).toMatchObject({
        [key(workspaceId, "q.md")]: "deleted",
      })
      // Main adds q.md again: B keeps its deletion.
      await run(
        remote,
        workspaceId,
        await remote.commit({ "q.md": "# Q again\n" }),
      )
      expect(await titles(workspaceId, ["q.md"])).toEqual({
        "q.md": "active: Q again",
      })
      expect(await statusOf(workspaceId, "feature")).toMatchObject({
        [key(workspaceId, "q.md")]: "deleted",
      })
    } finally {
      await remote.remove()
    }
  })

  it("a deleted branch loses its head, and the cleanup deletes its tree rows and its own file versions", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({ "a.md": "# A\n" })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      remote.git("checkout", "-q", "-f", "-b", "feature")
      const tip = await remote.commit({ "only-b.md": "# Only on B\n" })
      await run(remote, workspaceId, tip, overlay("feature", base))
      const scope = { orgId, workspaceId }
      const versionsOf = async () =>
        (
          await (
            await admin.query({
              query: `SELECT DISTINCT doc_key AS docKey FROM documents
                      WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}`,
              query_params: scope,
              format: "JSONEachRow",
              clickhouse_settings: { [ORG_SETTING]: orgId },
            })
          ).json<{ docKey: string }>()
        )
          .map((row) => row.docKey)
          .sort()
      expect(await versionsOf()).toEqual(
        [key(workspaceId, "a.md"), key(workspaceId, "only-b.md")].sort(),
      )
      await deleteBranchHead({ ...scope, branch: "feature" })
      expect(
        (await readyKnowledgeHeads(orgId, [workspaceId], "feature")).size,
      ).toBe(0)
      // After the grace times.
      await withLogger(createLogger({}), () =>
        cleanUpKnowledgePlane({
          ...scope,
          store,
          now: new Date(Date.now() + 2 * 86_400_000),
        }),
      )
      const branches = await (
        await admin.query({
          query: `SELECT DISTINCT branch FROM trees
                  WHERE org_id = {orgId:String} AND workspace_id = {workspaceId:String}`,
          query_params: scope,
          format: "JSONEachRow",
          clickhouse_settings: { [ORG_SETTING]: orgId },
        })
      ).json<{ branch: string }>()
      expect(branches).toEqual([{ branch: "main" }])
      expect(await versionsOf()).toEqual([key(workspaceId, "a.md")])
      expect(await statusOf(workspaceId)).toEqual({
        [key(workspaceId, "a.md")]: "active",
      })
    } finally {
      await remote.remove()
    }
  })

  it("a rename of the default branch keeps the reads on the earlier tree until the new tree is built from the stored file versions", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({ "a.md": "# A\n", "b.md": "# B\n" })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      // The setting names `trunk` now, at the same commit. Until its first
      // run completes, a read of the default branch uses the tree of main.
      remote.git("branch", "trunk")
      expect((await headOf(workspaceId)).branch).toBe("main")
      // A run of main as a branch that is not the default waits: it would
      // be its own base.
      expect(
        await run(remote, workspaceId, base, overlay("main", base)),
      ).toEqual({ mode: "waiting" })
      embeddings.requests = 0
      vision.calls = 0
      await withLogger(createLogger({}), () =>
        projectKnowledgePlane({
          orgId,
          workspaceId,
          remote: { url: remote.url, token: async () => undefined },
          root: "",
          branch: "trunk",
          defaultTip: null,
          tip: base,
          store,
          observedAt,
        }),
      )
      // The new tree comes from the stored file versions: no model call.
      expect({ embeddings: embeddings.requests, vision: vision.calls }).toEqual(
        {
          embeddings: 0,
          vision: 0,
        },
      )
      const head = await headOf(workspaceId)
      expect(head.branch).toBe("trunk")
      expect(await statusOf(workspaceId)).toEqual({
        [key(workspaceId, "a.md")]: "active",
        [key(workspaceId, "b.md")]: "active",
      })
      expect(await getKnowledgeState({ orgId, workspaceId })).toMatchObject({
        branch: "trunk",
        lastSha: base,
      })
      // Main is now a branch like the others: its tree becomes an empty
      // overlay on trunk.
      expect(
        await run(remote, workspaceId, base, overlay("main", base)),
      ).toMatchObject({ mode: "overlay" })
      expect(await statusOf(workspaceId, "main")).toEqual(
        await statusOf(workspaceId),
      )
    } finally {
      await remote.remove()
    }
  })
})

describe("the times of a file (CTX-1516, CTX-1710)", () => {
  // One commit, as a snapshot context repo has: each file is introduced at
  // Remote.timeOf(0), 2026-01-01. Only a file with no time of its own takes
  // that time.
  const pull = mergedPull(9, "Fix the timeout.", [], "2020-05-20T10:00:00Z")
  const issue = shopIssue({
    number: 7,
    title: "Checkout times out",
    body: "The checkout times out.",
    createdAt: "2020-05-01T00:00:00Z",
    closed: {
      at: "2020-06-01T00:00:00Z",
      by: ["https://github.com/acme/shop/pull/9"],
    },
  })
  const decision = {
    path: "knowledge/decisions/kep-1287.md",
    content: `---\n${stringify({
      kind: "Decision",
      name: "In-place resize",
      claims: [
        {
          to: `../../${issue.path}`,
          predicate: "INFLUENCES",
          evidence: { kind: "script" },
        },
      ],
    })}---\n# In-place resize\n\n**Status:** Implementable\n**Date:** 2019-01-18\n\nResize the pods in place.\n`,
  }
  const plain = {
    path: "knowledge/services/kubelet.md",
    content: "---\nkind: Service\n---\n# Kubelet\n\nResize the pods.\n",
  }
  const files = {
    [pull.path]: pull.content,
    [issue.path]: issue.content,
    [decision.path]: decision.content,
    [plain.path]: plain.content,
  }
  // The issue names the source file of acme/shop, which has no row.
  const paths = [...Object.keys(files), SHOP_SOURCE.path]

  /** The relations of a document with their validFrom, FROM_SOURCE out. */
  async function frontierOf(workspaceId: string, path: string) {
    const relations = await store.readFrontier(await viewOf(workspaceId), [
      { workspaceId, docKey: key(workspaceId, path) },
    ])
    return relations
      .filter(({ relation }) => relation.predicate !== "FROM_SOURCE")
      .map(({ direction, relation, neighbor }) => [
        direction,
        relation.predicate,
        neighbor?.path,
        relation.validFrom?.toISOString() ?? null,
      ])
  }

  it("a document has the times of its source, and updatedAfter finds what changed in the source (CTX-1710)", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, await remote.commit(files))
      const rows = await content(workspaceId, paths)
      expect(timesOf(rows, "created_at")).toEqual({
        [pull.path]: "2020-05-20T10:00:00.000Z",
        [issue.path]: "2020-05-01T00:00:00.000Z",
        [decision.path]: "2019-01-18T00:00:00.000Z",
        [plain.path]: Remote.timeOf(0).toISOString(),
      })
      // A mirror file was updated when its source changed; an authored file
      // at its last commit. The projection time is not a time of a document.
      expect(timesOf(rows, "updated_at")).toEqual({
        [pull.path]: MERGED_AT,
        [issue.path]: "2026-09-01T00:00:00.000Z",
        [decision.path]: Remote.timeOf(0).toISOString(),
        [plain.path]: Remote.timeOf(0).toISOString(),
      })

      // The projection ran now, but only the two sources changed after
      // August 2026.
      const found = await store.search(await viewOf(workspaceId), {
        vector: vectorOf("resize"),
        terms: ["checkout", "Resize", "timeout"],
        chunksPerDocument: 1,
        updatedAfter: new Date("2026-08-01T00:00:00Z"),
      })
      expect(found.map((hit) => hit.document.path).sort()).toEqual(
        [issue.path, pull.path].sort(),
      )
      expect(
        found.map(({ document }) => [
          document.path,
          document.createdAt?.toISOString(),
          document.updatedAt?.toISOString(),
        ]),
      ).toEqual(
        expect.arrayContaining([
          [issue.path, "2020-05-01T00:00:00.000Z", "2026-09-01T00:00:00.000Z"],
          [pull.path, "2020-05-20T10:00:00.000Z", MERGED_AT],
        ]),
      )

      // A claim with no time of its own holds from the Date of its
      // decision. The pull request that closed the issue is linked from the
      // close. No time filters the relations.
      expect(await frontierOf(workspaceId, decision.path)).toEqual([
        ["out", "INFLUENCES", issue.path, "2019-01-18T00:00:00.000Z"],
      ])
      expect((await frontierOf(workspaceId, issue.path)).sort()).toEqual(
        [
          ["in", "INFLUENCES", decision.path, "2019-01-18T00:00:00.000Z"],
          ["out", "LINKS_TO", pull.path, "2020-06-01T00:00:00.000Z"],
        ].sort(),
      )
    } finally {
      await remote.remove()
    }
  })

  it("links a done or canceled Linear issue to its merged pull request from its status date (CTX-1526)", async () => {
    const pulls = [
      { url: "https://github.com/acme/shop/pull/9", state: "merged" },
    ]
    const done = linearIssueFile({
      identifier: "ENG-4",
      completedAt: "2026-03-10T12:00:00Z",
      pulls,
    })
    const canceled = linearIssueFile({
      identifier: "ENG-5",
      canceledAt: "2026-04-10T12:00:00Z",
      pulls,
    })
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [pull.path]: pull.content,
          [done.path]: done.content,
          [canceled.path]: canceled.content,
        }),
      )
      const linksOf = async (path: string) =>
        (await frontierOf(workspaceId, path)).filter(
          ([direction]) => direction === "out",
        )
      expect(await linksOf(done.path)).toEqual([
        ["out", "LINKS_TO", pull.path, "2026-03-10T12:00:00.000Z"],
      ])
      expect(await linksOf(canceled.path)).toEqual([
        ["out", "LINKS_TO", pull.path, "2026-04-10T12:00:00.000Z"],
      ])
    } finally {
      await remote.remove()
    }
  })

  it("a delta that uses a stored file version gives the times of a full rebuild", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, await remote.commit(files))
      // The issue goes away and comes back with the same content: the
      // delta writes its tree row from the stored file version, with no
      // parse of the file.
      await remote.commit({ [issue.path]: null })
      const tip = await remote.commit({ [issue.path]: issue.content })
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "delta",
      })
      const rebuilt = await newWorkspace()
      await run(remote, rebuilt, tip)
      const delta = await content(workspaceId, paths)
      expect(delta).toEqual(await content(rebuilt, paths))
      expect(timesOf(delta, "created_at")[issue.path]).toBe(
        "2020-05-01T00:00:00.000Z",
      )
      expect(timesOf(delta, "updated_at")[issue.path]).toBe(
        "2026-09-01T00:00:00.000Z",
      )
    } finally {
      await remote.remove()
    }
  })
})

describe("case duplicates (CTX-1697)", () => {
  const shown = "knowledge/services/Billing.md"
  const other = "knowledge/services/billing.md"
  const guide = "knowledge/guides/deploy.md"

  /**
   * The search hits for the word `invoice` of the copies of the billing
   * file: the vector search also finds the other files.
   */
  async function invoiceHits(workspaceId: string, branch?: string) {
    const hits = await store.search(await viewOf(workspaceId, branch), {
      vector: vectorOf("invoice"),
      terms: ["invoice"],
      chunksPerDocument: 2,
    })
    return hits
      .map((hit) => hit.document.path)
      .filter((path) => path.startsWith("knowledge/services/"))
  }

  /** Each relation of the frontier of `path`, with the neighbor. */
  async function related(workspaceId: string, path: string) {
    return (
      await store.readFrontier(await viewOf(workspaceId), [
        { workspaceId, docKey: key(workspaceId, path) },
      ])
    ).map(({ direction, relation, neighbor }) => [
      direction,
      relation.predicate,
      neighbor.path,
      neighbor.status,
    ])
  }

  it("a read shows one copy of paths that differ only in case: the copy that Git changed last", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [other]: "# Billing\n\nThe old invoice rules.\n",
          [guide]:
            "# Deploy\n\nDeploy [billing](../services/Billing.md) after [it](../services/billing.md).\n",
        }),
      )
      expect((await headOf(workspaceId)).caseDuplicateRows).toBe(0)
      // A person commits the mixed-case copy one day later.
      const added = await run(
        remote,
        workspaceId,
        await remote.commit({
          [shown]: "# Billing\n\nThe new invoice rules.\n",
        }),
      )
      expect(added).toMatchObject({ mode: "delta", caseDuplicates: 1 })
      expect((await headOf(workspaceId)).caseDuplicateRows).toBe(1)
      expect(
        await getBranchHead({
          orgId,
          workspaceId,
          branch: (await headOf(workspaceId)).branch,
        }),
      ).toMatchObject({ caseDuplicates: 1 })

      expect(await invoiceHits(workspaceId)).toEqual([shown])
      // Both links of the guide go to the copy that the read shows.
      expect(await related(workspaceId, guide)).toEqual([
        ["out", "LINKS_TO", shown, "active"],
      ])
      expect(await related(workspaceId, shown)).toEqual([
        ["in", "LINKS_TO", guide, "active"],
      ])
      // The hidden copy reads as the copy that the read shows.
      expect(await related(workspaceId, other)).toEqual([
        ["in", "LINKS_TO", guide, "active"],
      ])
      const [document] = await store.readDocuments(await viewOf(workspaceId), [
        { workspaceId, docKey: key(workspaceId, other) },
      ])
      expect(document?.document.path).toBe(shown)
      const graph = await store.readGraph(await viewOf(workspaceId), 100)
      expect(graph.documents.map((row) => row.path).sort()).toEqual([
        guide,
        shown,
      ])
      expect(graph.relations.map((row) => row.dstDoc)).toEqual([
        key(workspaceId, shown),
      ])
      expect(
        (await store.listDocumentStatuses(await viewOf(workspaceId))).map(
          (row) => row.status,
        ),
      ).toEqual(["active", "active"])

      // An edit of the lowercase copy makes it the copy that Git changed last.
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [other]: "# Billing\n\nThe newest invoice rules.\n",
        }),
      )
      expect(await invoiceHits(workspaceId)).toEqual([other])
      expect(await related(workspaceId, guide)).toEqual([
        ["out", "LINKS_TO", other, "active"],
      ])

      // A repair removes the mixed-case copy. Its tombstone keeps the fold,
      // so the link to its path still goes to the file.
      const repaired = await run(
        remote,
        workspaceId,
        await remote.commit({ [shown]: null }),
      )
      expect(repaired).toMatchObject({ caseDuplicates: 0 })
      // The tombstone keeps the fold of the reads, but the tip has no hidden
      // copy: the tip check queues no repair.
      expect(
        await getBranchHead({
          orgId,
          workspaceId,
          branch: (await headOf(workspaceId)).branch,
        }),
      ).toMatchObject({ caseDuplicateRows: 1, caseDuplicates: 0 })
      expect(await invoiceHits(workspaceId)).toEqual([other])
      expect(await related(workspaceId, guide)).toEqual([
        ["out", "LINKS_TO", other, "active"],
      ])
    } finally {
      await remote.remove()
    }
  })

  it("a change and its revert between two runs still make the copy the one that Git changed last", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      const old = "# Billing\n\nThe old invoice rules.\n"
      await remote.commit({ [other]: old })
      await run(
        remote,
        workspaceId,
        await remote.commit({
          [shown]: "# Billing\n\nThe new invoice rules.\n",
        }),
      )
      expect(await invoiceHits(workspaceId)).toEqual([shown])
      // Two commits change the lowercase copy and change it back: the diff
      // of the next run does not hold it.
      await remote.commit({ [other]: "# Billing\n\nA draft.\n" })
      await run(remote, workspaceId, await remote.commit({ [other]: old }))
      expect(await invoiceHits(workspaceId)).toEqual([other])
    } finally {
      await remote.remove()
    }
  })

  it("a file that is not Markdown shows the copy that Git changed last too", async () => {
    const remote = await Remote.create()
    try {
      const workspaceId = await newWorkspace()
      await run(
        remote,
        workspaceId,
        await remote.commit({
          "knowledge/services/billing.html":
            "<html><body><p>The old invoice rules.</p></body></html>",
        }),
      )
      await run(
        remote,
        workspaceId,
        await remote.commit({
          "knowledge/services/Billing.html":
            "<html><body><p>The new invoice rules.</p></body></html>",
        }),
      )
      expect(await invoiceHits(workspaceId)).toEqual([
        "knowledge/services/Billing.html",
      ])
    } finally {
      await remote.remove()
    }
  })

  it("the view of a branch shows the copy of the default branch when the default branch changed it after the branch", async () => {
    const remote = await Remote.create()
    try {
      const base = await remote.commit({
        [other]: "# Billing\n\nThe old invoice rules.\n",
      })
      const workspaceId = await newWorkspace()
      await run(remote, workspaceId, base)
      remote.git("checkout", "-q", "-f", "-b", "feature")
      const branchTip = await remote.commit({
        [shown]: "# Billing\n\nThe branch invoice rules.\n",
      })
      await run(remote, workspaceId, branchTip, {
        overlay: { branch: "feature", defaultTip: base },
      })
      expect(await invoiceHits(workspaceId, "feature")).toEqual([shown])
      // The default branch changes its copy after the commit of the branch.
      remote.git("checkout", "-q", "-f", "main")
      const mainTip = await remote.commit({
        [other]: "# Billing\n\nThe newest invoice rules.\n",
      })
      await run(remote, workspaceId, mainTip)
      expect(await invoiceHits(workspaceId, "feature")).toEqual([other])
    } finally {
      await remote.remove()
    }
  })

  it("a full rebuild shows the same copy as the deltas, and the view of a branch folds too", async () => {
    const remote = await Remote.create()
    try {
      await remote.commit({ [other]: "# Billing\n\nThe old invoice rules.\n" })
      const tip = await remote.commit({
        [shown]: "# Billing\n\nThe new invoice rules.\n",
      })
      const workspaceId = await newWorkspace()
      expect(await run(remote, workspaceId, tip)).toMatchObject({
        mode: "full",
        caseDuplicates: 1,
      })
      expect(await invoiceHits(workspaceId)).toEqual([shown])

      remote.git("checkout", "-q", "-f", "-b", "feature")
      const branchTip = await remote.commit({
        "knowledge/services/BILLING.md":
          "# Billing\n\nThe branch invoice rules.\n",
      })
      await run(remote, workspaceId, branchTip, {
        overlay: { branch: "feature", defaultTip: tip },
      })
      expect(await invoiceHits(workspaceId, "feature")).toEqual([
        "knowledge/services/BILLING.md",
      ])
    } finally {
      await remote.remove()
    }
  })
})
