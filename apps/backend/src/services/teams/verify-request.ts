import { context, ROOT_CONTEXT } from "@opentelemetry/api"
import { createRemoteJWKSet, errors, jwtVerify } from "jose"
import { z } from "zod"

import { readBoundedJson } from "../connectors/bounded-json.js"

/*
 * The checks of a request of the Bot Connector service
 * (https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication).
 */

const METADATA_URL =
  "https://login.botframework.com/v1/.well-known/openidconfiguration"
/** Microsoft asks for a new read of the keys at least one time each day. */
const KEYS_MAX_AGE_MS = 12 * 60 * 60 * 1000

type KeySet = ReturnType<typeof createRemoteJWKSet>
let cached: { keys: KeySet; readAt: number } | undefined

async function connectorKeys(): Promise<KeySet> {
  if (cached && Date.now() - cached.readAt < KEYS_MAX_AGE_MS) return cached.keys
  const response = await fetch(METADATA_URL, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok)
    throw new Error(`The bot metadata request failed (${response.status})`)
  const { jwks_uri } = z
    .object({ jwks_uri: z.string().url() })
    .parse(await readBoundedJson(response, 64 * 1024))
  const url = new URL(jwks_uri)
  if (url.origin !== new URL(METADATA_URL).origin)
    throw new Error("The bot metadata names keys of another host")
  const keys = createRemoteJWKSet(url, { cacheMaxAge: KEYS_MAX_AGE_MS })
  cached = { keys, readAt: Date.now() }
  return keys
}

/**
 * The service URL in the token of a bot request, or null when the token does
 * not prove that Microsoft Teams sent the request to this bot. It throws when
 * the keys of Microsoft cannot be read.
 *
 * The key must be endorsed for Teams. The bot can have other channels, for
 * example Direct Line, whose clients write the request body, and so its
 * tenant.
 */
export async function verifyTeamsRequestToken(
  authorization: string | undefined,
  botId: string,
): Promise<string | null> {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(
    authorization ?? "",
  )?.[1]
  if (!token) return null
  // The read of the keys is not in the trace of the request: a message with no
  // mention leaves no span, and this check comes first.
  const keys = await context.with(ROOT_CONTEXT, connectorKeys)
  try {
    const { payload, protectedHeader } = await context.with(ROOT_CONTEXT, () =>
      jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer: "https://api.botframework.com",
        audience: botId,
        clockTolerance: 5 * 60,
        requiredClaims: ["exp"],
      }),
    )
    const key = keys.jwks()?.keys.find(({ kid }) => kid === protectedHeader.kid)
    const { endorsements } = z
      .object({ endorsements: z.array(z.string()).catch([]) })
      .parse(key ?? {})
    if (!endorsements.includes("msteams")) return null
    // The documentation writes `serviceUrl`, and its SDK reads `serviceurl`.
    const claim = Object.entries(payload).find(
      ([name]) => name.toLowerCase() === "serviceurl",
    )?.[1]
    return typeof claim === "string" ? claim : null
  } catch (error) {
    // The keys did not arrive: this says nothing about the token.
    if (
      !(error instanceof errors.JOSEError) ||
      error instanceof errors.JWKSTimeout ||
      error.code === "ERR_JOSE_GENERIC"
    )
      throw new Error("The keys of the Bot Connector cannot be read")
    return null
  }
}
