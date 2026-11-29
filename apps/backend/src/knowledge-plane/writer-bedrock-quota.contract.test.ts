import { createHash } from "node:crypto"
import http2 from "node:http2"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { createClient } from "@clickhouse/client"
import { config } from "dotenv"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { workspaces } from "../db/schema/workspaces.js"
import {
  createKnowledgeStore,
  type KnowledgeStore,
} from "../knowledge-store/knowledge-store.js"
import { migrateKnowledgeStore } from "../knowledge-store/migrate.js"
import { readyKnowledgeHeads } from "../models/knowledge-state.js"
import { createLogger, withLogger } from "../observability/logger.js"
import {
  knowledgeRowCounts,
  startClickHouse,
  userUrl,
} from "../test/clickhouse.js"
import { Remote } from "../test/knowledge-remote.js"
import { projectKnowledgePlane } from "./writer.js"

/*
 * The first projection of a Workspace on Bedrock at the default quota of a
 * new AWS account (CTX-1777): Titan Text Embeddings V2 takes 60 calls a
 * minute. A local HTTP/2 server is the Bedrock endpoint (the AWS SDK sends
 * InvokeModel over HTTP/2, and msw stops that request). It answers at a
 * fixed rate and throttles each call over it, as Bedrock does. The time
 * goes 40 times faster: 40 calls a second, with a burst of 60 calls. The
 * Workspace has the size of the Workspace of the release test that found
 * the bug: 177 files and 1,863 chunks. The writer, Git, Postgres and
 * ClickHouse are real. The test takes about 50 seconds: a smaller
 * Workspace finishes in the burst of the fake Bedrock, and a higher rate is
 * above the first rate of the pacer, so neither shows the pacing.
 */

const here = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(here, "../../.env.local"), quiet: true })

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_kquota_${suffix}`
const workspaceId = `ws_test_kquota_${suffix}`

/** The calls a second that the fake Bedrock answers, and its burst. */
const RATE = 40
const BURST = 60

/** A vector that only the text of the input decides. */
function vectorOf(text: string): number[] {
  const digest = createHash("sha256").update(text).digest()
  return Array.from(
    { length: 1024 },
    (_, i) => ((digest[i % digest.length] ?? 0) - 128) / 128,
  )
}

/**
 * The calls of the fake Bedrock: `answered` counts the answers of each input
 * text, and `throttled` the calls that got a ThrottlingException.
 */
const bedrock = {
  answered: new Map<string, number>(),
  throttled: 0,
}
let tokens = BURST
let filledAt = performance.now()

/** One token for each call: the bucket fills at RATE, up to BURST. */
function takeToken(): boolean {
  const now = performance.now()
  tokens = Math.min(BURST, tokens + ((now - filledAt) / 1000) * RATE)
  filledAt = now
  if (tokens < 1) return false
  tokens -= 1
  return true
}

const server = http2.createServer((request, response) => {
  let text = ""
  request.on("data", (part: Buffer) => {
    text += part.toString("utf8")
  })
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (!takeToken()) {
      bedrock.throttled++
      response.statusCode = 429
      response.setHeader("x-amzn-errortype", "ThrottlingException")
      response.end(
        JSON.stringify({
          message: "Too many requests, please wait before trying again.",
        }),
      )
      return
    }
    const { inputText } = JSON.parse(text) as { inputText: string }
    bedrock.answered.set(inputText, (bedrock.answered.get(inputText) ?? 0) + 1)
    response.end(
      JSON.stringify({
        embedding: vectorOf(inputText),
        inputTextTokenCount: 9,
      }),
    )
  })
})

let stopClickHouse: (() => Promise<void>) | undefined
let store: KnowledgeStore
let adminUrl: string
let remote: Remote | undefined

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  initDb(process.env.DATABASE_URL)
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Knowledge quota",
    createdAt: new Date(),
  })
  await withOrgDbContext(orgId, (db) =>
    db.insert(workspaces).values({
      id: workspaceId,
      orgId,
      slug: workspaceId.replaceAll("_", "-"),
      displayName: "Knowledge quota",
      workspaceRepositoryUrl: `https://github.com/example/${workspaceId}.git`,
      desiredDefaultBranch: "main",
    }),
  )
  const clickhouse = await startClickHouse()
  stopClickHouse = clickhouse.stop
  adminUrl = await clickhouse.freshDatabase()
  await migrateKnowledgeStore(adminUrl, {
    reader: "reader-test",
    writer: "writer-test",
  })
  store = createKnowledgeStore(
    userUrl(adminUrl, "ctxpipe_writer", "writer-test"),
  )
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as AddressInfo
  vi.stubEnv("MODEL_PROVIDER", "bedrock")
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "")
  vi.stubEnv("MODEL_BEDROCK_AWS_REGION", "us-east-1")
  // No Bedrock API key: the AWS SDK takes a defined (also an empty)
  // AWS_BEARER_TOKEN_BEDROCK as bearer auth.
  vi.stubEnv("BEDROCK_API_KEY", undefined)
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined)
  // The default AWS chain reads these, as from an ECS task role.
  vi.stubEnv("AWS_ACCESS_KEY_ID", "fixture-access")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret")
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", `http://127.0.0.1:${port}`)
}, 240_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise((done) => server.close(done))
  await store?.close()
  await stopClickHouse?.()
  await remote?.remove()
  await withOrgDbContext(orgId, (db) =>
    db.delete(workspaces).where(eq(workspaces.id, workspaceId)),
  )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await closeDb()
})

/**
 * 177 Markdown files with 10 or 11 sections each: one chunk for each
 * section (ADR-051), 1,863 in all. Each chunk has its own text.
 */
function workspaceFiles(): { files: Record<string, string>; chunks: number } {
  const files: Record<string, string> = {}
  let chunks = 0
  for (let file = 0; file < 177; file++) {
    const sections = file < 93 ? 11 : 10
    chunks += sections
    files[`knowledge/notes/note-${file}.md`] = [
      `# Note ${file}`,
      ...Array.from({ length: sections }, (_, section) =>
        [
          `## Part ${section}`,
          `The service ${file}-${section} writes its events to the queue. ${"Each consumer reads them in order. ".repeat(12)}`,
        ].join("\n\n"),
      ),
    ].join("\n\n")
  }
  return { files, chunks }
}

it("projects a Workspace of 1,863 chunks on Bedrock at the default quota: it paces the calls, retries each throttle, and embeds each chunk once", async () => {
  remote = await Remote.create()
  const { files, chunks } = workspaceFiles()
  const tip = await remote.commit(files)

  const summary = await withLogger(createLogger({}), () =>
    projectKnowledgePlane({
      orgId,
      workspaceId,
      remote: { url: remote?.url ?? "", token: async () => undefined },
      root: "",
      branch: "main",
      defaultTip: null,
      tip,
      store,
      observedAt: new Date("2026-11-29T06:12:43.000Z"),
    }),
  )

  expect(summary.mode).toBe("full")
  expect(
    (await readyKnowledgeHeads(orgId, [workspaceId])).get(workspaceId)?.sha,
  ).toBe(tip)
  // No lost work: each chunk got an answer one time, and each chunk row
  // holds its vector.
  expect(bedrock.answered.size).toBe(chunks)
  expect([...bedrock.answered.values()].every((count) => count === 1)).toBe(
    true,
  )
  const admin = createClient({ url: adminUrl })
  try {
    expect(
      (await knowledgeRowCounts(admin, { orgId, workspaceId })).chunks,
    ).toBe(chunks)
  } finally {
    await admin.close()
  }
  // The fake Bedrock throttled the calls over its rate, and the pacer kept
  // the throttles few: before CTX-1777, Bedrock throttled 4 to 7 calls for
  // each answer, and the projection stopped after 381 answers.
  expect(bedrock.throttled).toBeGreaterThan(0)
  expect(bedrock.throttled).toBeLessThan(chunks * 0.1)
}, 600_000)
