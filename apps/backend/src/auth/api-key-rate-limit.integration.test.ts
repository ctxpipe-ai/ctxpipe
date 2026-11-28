import { inArray } from "drizzle-orm"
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

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { apikeys } from "../db/schema/auth.js"
import { consumeApiKeyRequest } from "./api-key-rate-limit.js"

const HOUR = 60 * 60 * 1000
const limit = { maxRequests: 10, windowMs: HOUR }
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const keyIds: string[] = []

/** A new key row, so that each test starts with no window. */
async function newKey(): Promise<string> {
  const id = `apikey_rate_${suffix}_${keyIds.length}`
  keyIds.push(id)
  const now = new Date()
  await getSystemDb()
    .insert(apikeys)
    .values({
      id,
      configId: "organization",
      referenceId: `org_rate_${suffix}`,
      key: `hash_${id}`,
      createdAt: now,
      updatedAt: now,
    })
  return id
}

/** Send `count` requests, evenly spread over `spanMs`, and give each answer. */
async function send(keyId: string, count: number, spanMs: number) {
  const answers: Array<{ retryAfterMs: number } | undefined> = []
  for (let i = 0; i < count; i++) {
    answers.push(await consumeApiKeyRequest(keyId, limit))
    vi.advanceTimersByTime(spanMs / count)
  }
  return answers
}

/**
 * The hourly limit of an API key (CTX-1760). The Better Auth limiter moved its
 * window on each request, so steady traffic got the limit in total. These
 * tests use a real database and a fake clock.
 */
describe("API key hourly rate limit (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is required for this integration test")
    }
    initDb(process.env.DATABASE_URL)
  })

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-11-29T00:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  afterAll(async () => {
    if (keyIds.length > 0) {
      await getSystemDb().delete(apikeys).where(inArray(apikeys.id, keyIds))
    }
    await closeDb()
  })

  it("never refuses steady traffic below the limit over three hours", async () => {
    const keyId = await newKey()

    // 8 requests each hour for 3 hours: 24 in total, more than the limit.
    const answers = await send(keyId, 24, 3 * HOUR)

    expect(answers.filter((answer) => answer !== undefined)).toEqual([])
  })

  it("refuses a burst above the limit in one hour, and tells when the window ends", async () => {
    const keyId = await newKey()

    const allowed = await send(keyId, limit.maxRequests, 10 * 60 * 1000)
    const refused = await consumeApiKeyRequest(keyId, limit)

    expect(allowed.every((answer) => answer === undefined)).toBe(true)
    // The window started 10 minutes ago, so it ends in 50 minutes.
    expect(refused).toEqual({ retryAfterMs: 50 * 60 * 1000 })
  })

  it("allows the key again when the hour of its window ends", async () => {
    const keyId = await newKey()
    await send(keyId, limit.maxRequests, 60 * 1000)
    expect(await consumeApiKeyRequest(keyId, limit)).toBeDefined()

    vi.setSystemTime(new Date("2026-11-29T01:00:00Z"))

    const answers = await send(keyId, limit.maxRequests, 60 * 1000)
    expect(answers.every((answer) => answer === undefined)).toBe(true)
    expect(await consumeApiKeyRequest(keyId, limit)).toBeDefined()
  })

  it("lets no more than the limit through when the requests come at the same time", async () => {
    const keyId = await newKey()

    const answers = await Promise.all(
      Array.from({ length: 3 * limit.maxRequests }, () =>
        consumeApiKeyRequest(keyId, limit),
      ),
    )

    expect(answers.filter((answer) => answer === undefined)).toHaveLength(
      limit.maxRequests,
    )
  })
})
