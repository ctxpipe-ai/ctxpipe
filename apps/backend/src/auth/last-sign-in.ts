import type { GenericEndpointContext } from "better-auth"

import { getSystemDb } from "../db/client.js"
import { userLastSignIn } from "../db/schema/user_last_sign_in.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"

/*
 * The place of each user's last sign-in, for the map of the operator console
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

/** A header value as text. Cloudflare sends UTF-8, and `Headers` reads each byte as one character. */
function utf8(value: string): string {
  // A character above U+00FF is not one byte: the value is text already.
  if ([...value].some((char) => char.charCodeAt(0) > 0xff)) return value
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
  const city = utf8(headers?.get("cf-ipcity")?.trim() ?? "")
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

/**
 * Better Auth `databaseHooks.session.create.after`: replace the user's last
 * sign-in with this session's time and place. A failure does not fail the
 * sign-in: the log names the SQLSTATE only.
 */
export async function recordLastSignIn(
  session: { userId: string; createdAt: Date },
  context: GenericEndpointContext | null,
): Promise<void> {
  const row = {
    signedInAt: new Date(session.createdAt),
    ...placeFromHeaders(context?.headers ?? context?.request?.headers),
  }
  try {
    await getSystemDb()
      .insert(userLastSignIn)
      .values({ userId: session.userId, ...row })
      .onConflictDoUpdate({ target: userLastSignIn.userId, set: row })
  } catch (error) {
    log.error({
      step: "auth.last-sign-in",
      message: "Last sign-in: recording the place failed",
      sqlState: sqlState(error),
    })
  }
}
