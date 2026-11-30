import { defaultKeyHasher } from "@better-auth/api-key"
import { APIError } from "better-auth/api"
import { and, eq, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { apiKeyRequestWindows } from "../db/schema/api_key_request_windows.js"
import { apikeys } from "../db/schema/auth.js"

/**
 * The requests that one API key can make in one hour. In the 14 days to
 * 2026-11-29, the busiest production key made 688 MCP requests in its busiest
 * hour, and the busiest OAuth user made 1,711 (HyperDX). 5,000 gives an agent
 * clear headroom above both.
 */
export const API_KEY_RATE_LIMIT = {
  maxRequests: 5000,
  windowMs: 60 * 60 * 1000,
}

/**
 * Count one request of the API key with this value, in a fixed window, before
 * Better Auth checks the key (CTX-1760). The first request after a window
 * ends starts a new window. Thus a key can make `maxRequests` in each window,
 * also with steady traffic. One upsert finds the key by its hash, counts the
 * request, and checks the limit, so concurrent requests cannot go above it,
 * and a request reads the key row only in Better Auth. With `personalOnly`,
 * an organization key does not count.
 *
 * When the key is at its limit, it gives the key id and the milliseconds
 * until the window ends. Then the upsert updates no row, and Better Auth does
 * not check the key, so a refused request writes nothing. An unknown key gets
 * no window, and Better Auth refuses it.
 *
 * The `@better-auth/api-key` limiter does not do this: each request moves its
 * window, so a key gets `maxRequests` in total until it is idle for a window.
 */
export async function limitApiKey(
  key: string,
  { personalOnly = false, limit = API_KEY_RATE_LIMIT } = {},
): Promise<{ keyId: string; retryAfterMs: number } | undefined> {
  const db = getSystemDb()
  const now = new Date()
  const windows = apiKeyRequestWindows
  const keyMatches = and(
    eq(apikeys.key, await defaultKeyHasher(key)),
    personalOnly ? eq(apikeys.configId, "default") : undefined,
  )
  const windowEnded = sql`${windows.windowStart} <= ${new Date(now.getTime() - limit.windowMs).toISOString()}::timestamptz`
  const [counted] = await db
    .insert(windows)
    .select(
      db
        .select({
          apiKeyId: apikeys.id,
          windowStart: sql`${now.toISOString()}::timestamptz`.as(
            "window_start",
          ),
          requestCount: sql`1`.as("request_count"),
        })
        .from(apikeys)
        .where(keyMatches)
        .limit(1),
    )
    .onConflictDoUpdate({
      target: windows.apiKeyId,
      set: {
        windowStart: sql`CASE WHEN ${windowEnded} THEN ${now.toISOString()}::timestamptz ELSE ${windows.windowStart} END`,
        requestCount: sql`CASE WHEN ${windowEnded} THEN 1 ELSE ${windows.requestCount} + 1 END`,
      },
      setWhere: sql`${windowEnded} OR ${windows.requestCount} < ${limit.maxRequests}`,
    })
    .returning({ apiKeyId: windows.apiKeyId })
  if (counted) return undefined

  // No count: the key is unknown, or it is at its limit.
  const [window] = await db
    .select({ keyId: windows.apiKeyId, windowStart: windows.windowStart })
    .from(windows)
    .innerJoin(apikeys, eq(apikeys.id, windows.apiKeyId))
    .where(keyMatches)
    .limit(1)
  if (!window) return undefined
  const endsAt = window.windowStart.getTime() + limit.windowMs
  return {
    keyId: window.keyId,
    retryAfterMs: Math.max(1, endsAt - now.getTime()),
  }
}

/**
 * The part of the Better Auth before hook for the `x-api-key` header
 * (CTX-1760). Better Auth checks that header on each endpoint, and it makes a
 * session from a personal key only. It refuses an organization key in the
 * header before any write, so that is no request of the key. A key at its
 * limit gets the error of the Better Auth limiter.
 */
export async function limitApiKeyHeader(ctx: {
  headers?: Headers
}): Promise<void> {
  const key = ctx.headers?.get("x-api-key")
  if (!key) return
  const limited = await limitApiKey(key, { personalOnly: true })
  if (!limited) return
  throw new APIError("TOO_MANY_REQUESTS", {
    message: "Rate limit exceeded.",
    code: "RATE_LIMITED",
    details: { tryAgainIn: limited.retryAfterMs },
  })
}
