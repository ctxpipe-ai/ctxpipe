import type { GenericEndpointContext } from "better-auth"
import { tryGetContext } from "hono/context-storage"

import type { AppEnv } from "../app/env.js"
import { getSystemDb } from "../db/client.js"
import { userLastSignIn } from "../db/schema/user_last_sign_in.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"
import { isMcpRequestPath } from "./mcp-scopes.js"

/*
 * The place of each user's last sign-in, or of the last day that the user's
 * session was extended, for the map of the operator console
 * (`console_read.user_places`). It is only what Cloudflare adds to the
 * request: `cf-ipcountry` (IP geolocation, on by default), and `cf-ipcity`,
 * `cf-iplatitude` and `cf-iplongitude` (the zone's managed transform "Add
 * visitor location headers"). ctxpipe does no lookup of its own and stores no
 * address. The coordinates are rounded to 0.1 degree, about 11 km.
 *
 * A client can send these headers itself where no Cloudflare is in front of
 * the app. Then it can only change the place of its own user, and only the
 * console shows it. Agents' reads and the audit records never hold a place.
 */

type Place = {
  country: string | null
  city: string | null
  latitude: number | null
  longitude: number | null
}

/** A header value that `Headers` read byte by byte, decoded again as the UTF-8 that Cloudflare sends. */
function decodeUtf8Header(value: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(value, "latin1"),
    )
  } catch {
    return value
  }
}

/** One coordinate, rounded to 0.1 degree, or null when it is missing or out of range. */
function coordinate(value: string | null, limit: number): number | null {
  if (value === null || value.trim() === "") return null
  const n = Number(value)
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null
  // `|| 0` stores 0 in place of -0.
  return Math.round(n * 10) / 10 || 0
}

/** The place in the Cloudflare headers. A part that is missing or not valid is null. */
export function placeFromHeaders(headers: Headers | undefined): Place {
  // `XX` is an unknown country and `T1` is Tor: neither matches.
  const country = headers?.get("cf-ipcountry")?.trim().toUpperCase() ?? ""
  const city = decodeUtf8Header(headers?.get("cf-ipcity")?.trim() ?? "")
  const latitude = coordinate(headers?.get("cf-iplatitude") ?? null, 90)
  const longitude = coordinate(headers?.get("cf-iplongitude") ?? null, 180)
  const located = latitude !== null && longitude !== null
  return {
    country: /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : null,
    city: city && city.length <= 100 && !/\p{Cc}/u.test(city) ? city : null,
    latitude: located ? latitude : null,
    longitude: located ? longitude : null,
  }
}

/** Replaces these columns of the user's row. A failure only logs the user and the SQLSTATE, never the place. */
async function record(
  row: typeof userLastSignIn.$inferInsert & Place,
): Promise<void> {
  try {
    await getSystemDb()
      .insert(userLastSignIn)
      .values(row)
      .onConflictDoUpdate({ target: userLastSignIn.userId, set: row })
  } catch (error) {
    log.error({
      step: "auth.last-sign-in",
      message: "Last sign-in: recording the place failed",
      userId: row.userId,
      sqlState: sqlState(error),
    })
  }
}

/**
 * Better Auth `databaseHooks.session.create.after`: replace the user's last
 * sign-in with this session's time and place. A failure does not fail the
 * sign-in.
 */
export async function recordLastSignIn(
  session: { userId: string; createdAt: Date },
  context: GenericEndpointContext | null,
): Promise<void> {
  await record({
    userId: session.userId,
    signedInAt: session.createdAt,
    placeRecordedAt: session.createdAt,
    ...placeFromHeaders(context?.headers),
  })
}

/**
 * Better Auth `databaseHooks.session.update.after`: replace the user's place,
 * not the sign-in time, when Better Auth extends a session (`updateAge`, once
 * a day of use). Else a user who stays signed in keeps the place of an old
 * sign-in, or has none. Better Auth keeps the session as it was before the
 * update in the context, and only an extension moves `expiresAt`: a change of
 * the active organization does not. A request with no place changes nothing.
 *
 * Only a request with the session cookie counts, and not one to `/mcp`. A
 * session token as a Bearer token extends the session too, but its client can
 * be hosted, and then the place is a data center, not the user's. Better Auth
 * turns that token into a cookie and keeps the `Authorization` header.
 */
export async function recordExtendedSessionPlace(
  session: { userId: string; expiresAt: Date; updatedAt: Date },
  context: GenericEndpointContext | null,
): Promise<void> {
  const before = context?.context.session?.session
  if (!before || session.expiresAt <= before.expiresAt) return
  if (context.headers?.has("authorization")) return
  if (isMcpRequestPath(tryGetContext<AppEnv>()?.req.path ?? "")) return
  const place = placeFromHeaders(context.headers)
  if (Object.values(place).every((part) => part === null)) return
  await record({
    userId: session.userId,
    placeRecordedAt: session.updatedAt,
    ...place,
  })
}
