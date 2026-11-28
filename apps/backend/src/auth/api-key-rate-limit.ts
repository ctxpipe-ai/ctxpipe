import { eq, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { apiKeyRequestWindows } from "../db/schema/api_key_request_windows.js"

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
 * Count one request of an API key in a fixed window. The first request after
 * a window ends starts a new window. Thus a key can make `maxRequests` in each
 * window, also with steady traffic. One upsert counts the request and checks
 * the limit, so concurrent requests cannot go above it. Returns the
 * milliseconds until the window ends when the key is at its limit, or
 * undefined when the request can continue. The upsert writes one small row
 * for each accepted request. It updates no row for a refused request.
 *
 * The `@better-auth/api-key` limiter does not do this: each request moves its
 * window, so a key gets `maxRequests` in total until it is idle for a window.
 */
export async function consumeApiKeyRequest(
  apiKeyId: string,
  limit = API_KEY_RATE_LIMIT,
): Promise<number | undefined> {
  const db = getSystemDb()
  const now = new Date()
  const windows = apiKeyRequestWindows
  const windowEnded = sql`${windows.windowStart} <= ${new Date(now.getTime() - limit.windowMs).toISOString()}::timestamptz`
  const [counted] = await db
    .insert(windows)
    .values({ apiKeyId, windowStart: now, requestCount: 1 })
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

  const [window] = await db
    .select({ windowStart: windows.windowStart })
    .from(windows)
    .where(eq(windows.apiKeyId, apiKeyId))
    .limit(1)
  const endsAt =
    (window?.windowStart.getTime() ?? now.getTime()) + limit.windowMs
  return Math.max(1, endsAt - now.getTime())
}
