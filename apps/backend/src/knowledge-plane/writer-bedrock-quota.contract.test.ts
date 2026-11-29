import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { createClient } from "@clickhouse/client"
import { config } from "dotenv"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, expect, it } from "vitest"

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
  type BedrockAnswer,
  type BedrockRequest,
  cohereEmbedAnswer,
  startFakeBedrockRuntime,
} from "../test/bedrock-runtime.js"
import {
  knowledgeRowCounts,
  startClickHouse,
  userUrl,
} from "../test/clickhouse.js"
import { Remote } from "../test/knowledge-remote.js"
import { projectKnowledgePlane } from "./writer.js"

/*
 * The first projection of a Workspace on Bedrock at the default quotas of a
 * new AWS account (CTX-1777, CTX-1785). The plane embeds with Cohere Embed
 * v4 through the US inference profile: 20 calls and 300,000 tokens a
 * minute, and up to 96 texts in one call. A local HTTP/2 server is the
 * Bedrock endpoint (`startFakeBedrockRuntime`). It answers within both
 * quotas and throttles each call over them, as Bedrock does. The time goes
 * 40 times faster. The Workspace has the size of the Workspace of the
 * release test that found the bug: 177 files and 1,863 chunks of about
 * 1,900 characters. The writer, Git, Postgres and ClickHouse are real.
 */

const here = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(here, "../../.env.local"), quiet: true })

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
const orgId = `org_test_kquota_${suffix}`
const workspaceId = `ws_test_kquota_${suffix}`

/** How much faster the time of the fake Bedrock goes. */
const SPEED = 40

/** A vector that only the text of the input decides. */
function vectorOf(text: string): number[] {
  const digest = createHash("sha256").update(text).digest()
  return Array.from(
    { length: 1024 },
    (_, i) => ((digest[i % digest.length] ?? 0) - 128) / 128,
  )
}

/**
 * A quota of one minute: the bucket fills at `perMinute` (in the time of
 * the fake), up to `perMinute`.
 */
function minuteQuota(perMinute: number) {
  let left = perMinute
  let filledAt = performance.now()
  return (cost: number): boolean => {
    const now = performance.now()
    left = Math.min(
      perMinute,
      left + ((now - filledAt) / 60_000) * SPEED * perMinute,
    )
    filledAt = now
    if (left < cost) return false
    left -= cost
    return true
  }
}
const calls = minuteQuota(20)
const tokens = minuteQuota(300_000)

/**
 * The calls of the fake Bedrock: `answered` counts the answers of each input
 * text, `throttled` the calls that got a ThrottlingException, and
 * `batchSizes` the texts of each call.
 */
const bedrock = {
  answered: new Map<string, number>(),
  throttled: 0,
  batchSizes: [] as number[],
}

function answer(request: BedrockRequest): BedrockAnswer {
  const { texts } = request.body as { texts: string[] }
  bedrock.batchSizes.push(texts.length)
  // The fake counts one token for each 4 bytes of UTF-8.
  const cost = Math.ceil(Buffer.byteLength(texts.join(""), "utf8") / 4)
  if (!calls(1) || !tokens(cost)) {
    bedrock.throttled++
    return "throttle"
  }
  for (const text of texts)
    bedrock.answered.set(text, (bedrock.answered.get(text) ?? 0) + 1)
  return cohereEmbedAnswer(request.body, vectorOf)
}

let stopClickHouse: (() => Promise<void>) | undefined
let stopBedrock: (() => Promise<void>) | undefined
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
  stopBedrock = (await startFakeBedrockRuntime(answer)).close
}, 240_000)

afterAll(async () => {
  await stopBedrock?.()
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
 * 177 Markdown files with 10 or 11 sections each: one chunk of about 1,900
 * characters for each section (ADR-051), 1,863 in all. Each chunk has its
 * own text.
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
          `The service ${file}-${section} writes its events to the queue. ${"Each consumer reads them in order. ".repeat(52)}`,
        ].join("\n\n"),
      ),
    ].join("\n\n")
  }
  return { files, chunks }
}

it("projects a Workspace of 1,863 chunks on Bedrock at the default quotas in a few minutes: it sends batches of 96 texts, paces them, retries each throttle, and embeds each chunk once", async () => {
  remote = await Remote.create()
  const { files, chunks } = workspaceFiles()
  const tip = await remote.commit(files)
  const start = performance.now()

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

  // In the time of Bedrock: the release test waits 30 minutes.
  const minutes = ((performance.now() - start) * SPEED) / 60_000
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
  // About 940,000 tokens at 300,000 tokens a minute: the projection
  // waits for the quota, and it is done well within the 30 minutes.
  expect(minutes).toBeGreaterThan(2)
  expect(minutes).toBeLessThan(10)
  // Batches of at most 96 texts: 20 batches, not 1,863 calls of one text.
  expect(Math.max(...bedrock.batchSizes)).toBe(96)
  expect(bedrock.batchSizes.length - bedrock.throttled).toBe(
    Math.ceil(chunks / 96),
  )
  // The fake Bedrock throttled the calls over the quota, and the pacer kept
  // the throttles few.
  expect(bedrock.throttled).toBeGreaterThan(0)
  expect(bedrock.throttled).toBeLessThan(40)
}, 600_000)
