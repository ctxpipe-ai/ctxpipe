import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"

import { defaultKeyHasher } from "@better-auth/api-key"
import { desc, eq } from "drizzle-orm"
import type { Context, MiddlewareHandler, Next } from "hono"
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  type JSONWebKeySet,
  jwtVerify,
} from "jose"

import type { AppEnv } from "../app/env.js"
import { getSystemDb } from "../db/client.js"
import {
  apikeys,
  oauthAccessTokens,
  sessions,
  users,
} from "../db/schema/auth.js"
import {
  applyAttribution,
  attributesForOrgApiKey,
} from "../observability/attribution.js"
import { getLogger } from "../observability/logger.js"
import { recordApiKeyEvent } from "./api-key-events.js"
import { limitApiKey } from "./api-key-rate-limit.js"
import { isBanned, isOrgApiKeyMakerBanned, isTokenRevoked } from "./ban.js"
import { callPrincipalFromContext, resolveCallOrg } from "./call-org.js"
import { type AuthSession, type AuthUser, getAuth } from "./config.js"
import {
  isMcpRequestPath,
  MCP_READ_SCOPE,
  quoteHeaderValue,
} from "./mcp-scopes.js"
import { isLegacyConnectionLive } from "./oauth-grants.js"
import {
  isOAuthGrantId,
  OAUTH_GRANT_CLAIM,
  OAUTH_ORGANIZATION_CLAIM,
} from "./oauth-organization.js"

/** Seconds — small skew between issuers, clients, and this server (Better Auth / jose guidance). */
const JWT_CLOCK_TOLERANCE_SECONDS = 60

/** JWKS is stable; refetch periodically and on verification / kid mismatch. */
const JWKS_TTL_MS = 10 * 60 * 1000

let jwksCache: { jwks: JSONWebKeySet; fetchedAt: number } | null = null

/** Test hook: clears in-memory JWKS cache between cases. */
export function resetBearerJwksCacheForTests(): void {
  jwksCache = null
}

function invalidateJwksCache(): void {
  jwksCache = null
}

function getCachedJwks(): JSONWebKeySet | null {
  if (!jwksCache) return null
  if (Date.now() - jwksCache.fetchedAt > JWKS_TTL_MS) {
    invalidateJwksCache()
    return null
  }
  return jwksCache.jwks
}

function setJwksCache(jwks: JSONWebKeySet): void {
  jwksCache = { jwks, fetchedAt: Date.now() }
}

/** Absolute URL of RFC 9728 protected resource metadata for the MCP HTTP endpoint. */
export function mcpOAuthProtectedResourceMetadataUrl(
  authBaseUrl: string,
): string {
  const base = authBaseUrl.replace(/\/$/, "")
  return `${base}/.well-known/oauth-protected-resource/mcp`
}

function wwwAuthenticateInvalidToken(
  errorDescription: string,
): Record<string, string> {
  const esc = quoteHeaderValue(errorDescription)
  return {
    "WWW-Authenticate": `Bearer error="invalid_token", error_description="${esc}"`,
  }
}

function wwwAuthenticateInvalidTokenMcp(
  errorDescription: string,
  authBaseUrl: string,
): Record<string, string> {
  const esc = quoteHeaderValue(errorDescription)
  const meta = mcpOAuthProtectedResourceMetadataUrl(authBaseUrl)
  const metaEsc = quoteHeaderValue(meta)
  return {
    "WWW-Authenticate": `Bearer error="invalid_token", error_description="${esc}", scope="${MCP_READ_SCOPE}", resource_metadata="${metaEsc}"`,
  }
}

/**
 * RFC 6750: when the client sent no credentials, the resource server must not put
 * `error` / `error_description` on `WWW-Authenticate`. Some OAuth/OIDC clients
 * (including remote MCP hosts) only start the authorization code flow when they
 * see a bare `Bearer` challenge plus `resource_metadata`.
 */
function wwwAuthenticateMcpDiscovery(
  authBaseUrl: string,
): Record<string, string> {
  const meta = mcpOAuthProtectedResourceMetadataUrl(authBaseUrl)
  const metaEsc = quoteHeaderValue(meta)
  return {
    "WWW-Authenticate": `Bearer scope="${MCP_READ_SCOPE}", resource_metadata="${metaEsc}"`,
  }
}

type WwwAuthMcpKind = "invalid_token" | "discovery"

function wwwAuthenticateForMcpRoute(
  c: { req: { path: string }; var: { env: AppEnv["Variables"]["env"] } },
  errorDescription: string,
  kind: WwwAuthMcpKind = "invalid_token",
): Record<string, string> {
  if (!isMcpRequestPath(c.req.path)) {
    return wwwAuthenticateInvalidToken(errorDescription)
  }
  if (kind === "discovery") {
    return wwwAuthenticateMcpDiscovery(c.var.env.AUTH_BASE_URL)
  }
  return wwwAuthenticateInvalidTokenMcp(
    errorDescription,
    c.var.env.AUTH_BASE_URL,
  )
}

/**
 * A 401 for a credential that is not an API key, with the reason on the
 * span and on the wide event. A refused key has its own event
 * ({@link recordApiKeyRefusal}).
 */
function unauthorized(
  c: Context<AppEnv>,
  reason: string,
  errorDescription: string,
  kind?: WwwAuthMcpKind,
) {
  applyAttribution({ "ctxpipe.auth.refusal_reason": reason })
  return c.json(
    { error: "Unauthorized" },
    401,
    wwwAuthenticateForMcpRoute(c, errorDescription, kind),
  )
}

/** A banned user acts with no credential (`ban.ts`). */
function refuseBannedUser(c: Context<AppEnv>, user: AuthUser) {
  return isBanned(user)
    ? unauthorized(c, "user_banned", "The user is banned")
    : undefined
}

/**
 * The answer to a refused API key. A key that hit its rate limit on `/mcp`
 * gets 429 with Retry-After: a 401 makes an OAuth client sign in again.
 */
function apiKeyRefusedResponse(
  c: Context<AppEnv>,
  refusal: OrgApiKeyRefusal,
  errorDescription = "The API key could not be validated",
) {
  if (isMcpRequestPath(c.req.path) && refusal.retryAfterSeconds !== undefined) {
    return c.json({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(refusal.retryAfterSeconds),
    })
  }
  return c.json(
    { error: "Unauthorized" },
    401,
    wwwAuthenticateForMcpRoute(c, errorDescription),
  )
}

function requestHasBearerCredential(raw: Request): boolean {
  const h = raw.headers.get("authorization")
  if (!h?.startsWith("Bearer ")) return false
  return h.slice("Bearer ".length).trim().length > 0
}

function logBearerAuthFailure(
  err: unknown,
  extra: { kid?: string } = {},
): void {
  const wrapped =
    err instanceof Error ? err : new Error(String(err), { cause: err })
  getLogger().error(wrapped, {
    kid: extra.kid,
    reason: "bearer_token_validation",
  })
}

async function resolveJwks(
  auth: ReturnType<typeof getAuth>,
  authBaseUrl: string,
  forceRefresh: boolean,
): Promise<JSONWebKeySet> {
  if (!forceRefresh) {
    const cached = getCachedJwks()
    if (cached) return cached
  }

  const jwksUrl = new URL("/.auth/api/v1/auth/jwks", authBaseUrl)
  let response = await auth.handler(new Request(jwksUrl)).catch((err) => {
    getLogger().error("Error fetching JWKS", { error: err })
    return new Response(null, { status: 500 })
  })

  if (!response.ok && response.status >= 500) {
    await new Promise((r) => setTimeout(r, 50))
    response = await auth.handler(new Request(jwksUrl))
  }

  if (!response.ok) {
    throw new Error(`Unable to load JWKS: ${response.status}`)
  }

  const jwks = await response.json()
  setJwksCache(jwks)
  return jwks
}

function isLikelyJwksKeyProblem(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as { code?: string }).code
  if (code === "ERR_JWT_EXPIRED") return false
  if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") return false
  return true
}

/**
 * `@better-auth/oauth-provider` stores opaque access tokens as
 * `base64url(sha256(token))` (default `storeTokens: "hashed"`). We hash the
 * incoming bearer the same way before looking it up.
 */
function hashOpaqueAccessToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url")
}

async function resolveBearerPrincipal(
  userId: string,
  sessionId: string | null | undefined,
): Promise<{ session: AuthSession | null; user: AuthUser } | null> {
  const db = getSystemDb()
  if (sessionId) {
    const rows = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, sessionId))
      .limit(1)
    if (rows[0]) return rows[0]
  }

  const sessionRows = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(users.id, userId))
    .orderBy(desc(sessions.updatedAt))
    .limit(1)
  if (sessionRows[0]) return sessionRows[0]

  const userRows = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return userRows[0] ? { session: null, user: userRows[0] } : null
}

async function resolveOpaqueAccessToken(token: string): Promise<{
  session: AuthSession | null
  user: AuthUser
  oauthReferenceId: string | null
  oauthClientId: string | null
  oauthScopes: string[]
} | null> {
  const db = getSystemDb()
  const hashed = hashOpaqueAccessToken(token)
  const tokenRows = await db
    .select()
    .from(oauthAccessTokens)
    .where(eq(oauthAccessTokens.token, hashed))
    .limit(1)
  const record = tokenRows[0]
  if (!record || !record.userId) return null
  if (!record.expiresAt || record.expiresAt.getTime() <= Date.now()) return null
  // Better Auth revokes the token, for example when its session signs out.
  if (record.revoked) return null
  // A key-bound token needs a proof of the key, and ctxpipe checks none.
  if (record.confirmation != null) return null

  const principal = await resolveBearerPrincipal(
    record.userId,
    record.sessionId,
  )
  return principal
    ? {
        ...principal,
        oauthReferenceId: record.referenceId ?? null,
        oauthClientId: record.clientId ?? null,
        oauthScopes: record.scopes,
      }
    : null
}

async function resolveSessionToken(
  token: string,
): Promise<{ session: AuthSession; user: AuthUser } | null> {
  const db = getSystemDb()
  const rows = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.token, token))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  if (row.session.expiresAt && row.session.expiresAt.getTime() <= Date.now()) {
    return null
  }
  return row
}

export type RequestSession = Awaited<
  ReturnType<ReturnType<typeof getAuth>["api"]["getSession"]>
>

/**
 * The Better Auth session of the request headers. The first caller starts the
 * lookup and keeps it in `c.var`. The evlog identify middleware and
 * {@link withCookieAuth} share it, so one request reads the session one time.
 * Both callers run before a route handler, and no handler reads this value, so
 * a session change in a handler cannot see a stale value.
 */
export function requestSession(c: Context<AppEnv>): Promise<RequestSession> {
  const known = c.get("sessionLookup")
  if (known) return known
  const lookup = getAuth().api.getSession({ headers: c.req.raw.headers })
  c.set("sessionLookup", lookup)
  return lookup
}

export const withCookieAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("user") || c.get("session") || c.get("orgApiKey")) return next()
  const started = performance.now()
  const apiKeyHeader = c.req.header("x-api-key")?.trim()
  let authSession: RequestSession = null
  try {
    authSession = await requestSession(c)
  } catch (err) {
    if (!apiKeyHeader) throw err
    // getSession checks a personal key and deletes it when it is expired, so
    // a later verify finds no row. Record the reason of getSession here. An
    // organization key gets `INVALID_API_KEY` from getSession and falls
    // through to verify.
    const refusal = await personalApiKeyRefusal(err, apiKeyHeader)
    if (refusal) {
      recordApiKeyRefusal(refusal)
      return apiKeyRefusedResponse(c, refusal)
    }
    authSession = null
  }
  const resolvedIn = Math.round(performance.now() - started)
  if (!authSession?.user || !authSession.session) {
    getLogger().set({ auth: { resolvedIn, identified: false } })
    if (authSession?.user && !authSession.session) {
      return unauthorized(c, "session_invalid", "Session invalid or missing")
    }
    return next()
  }
  const banned = refuseBannedUser(c, authSession.user)
  if (banned) return banned
  // @better-auth/api-key 1.6.23 sets this mocked session id to the key id
  // inside getSession, after validateApiKey has already counted the request.
  if (apiKeyHeader) c.set("personalApiKeyId", authSession.session.id)
  c.set("user", authSession.user)
  c.set("session", authSession.session)
  applyPrincipalAttribution(c, apiKeyHeader ? "personal_key" : "cookie")
  getLogger().set({
    user: { id: authSession.user.id },
    auth: { resolvedIn, identified: true },
  })
  return next()
}

/** How the request proved who it is: the value of `ctxpipe.auth.method`. */
type AuthMethod =
  | "cookie"
  | "personal_key"
  | "org_key"
  | "oauth"
  | "bearer_key"
  | "session_token"

function applyPrincipalAttribution(
  c: Context<AppEnv>,
  method: AuthMethod,
): void {
  applyAttribution({ "ctxpipe.auth.method": method })
  const orgApiKey = c.get("orgApiKey")
  const userId = c.get("user")?.id
  const oauthClientId = c.get("oauthClientId")
  const personalApiKeyId = c.get("personalApiKeyId")
  if (orgApiKey) {
    applyAttribution(attributesForOrgApiKey(orgApiKey))
    return
  }
  if (!userId && !oauthClientId) return
  const actorType =
    oauthClientId || c.get("oauthReferenceId") ? "oauth_client" : "user"
  applyAttribution({
    "ctxpipe.actor.type": actorType,
    ...(userId ? { "enduser.id": userId } : {}),
    ...(personalApiKeyId ? { "ctxpipe.api_key.id": personalApiKeyId } : {}),
    ...(oauthClientId ? { "ctxpipe.oauth.client_id": oauthClientId } : {}),
  })
}

type BearerApiKeyAuthResult =
  | {
      kind: "user"
      user: AuthUser
      session: AuthSession
      personalApiKeyId: string
    }
  | {
      kind: "org"
      orgApiKey: NonNullable<AppEnv["Variables"]["orgApiKey"]>
    }
  | { kind: "invalid"; refusal: OrgApiKeyRefusal }

type OrgApiKeyRefusal = {
  /** `invalid`, `expired`, `disabled`, `rate_limited`, `not_org_key`, or `maker_banned`. */
  reason: string
  /** The key id, when the auth library tells it or the key row still exists. */
  keyId?: string
  /** For `rate_limited`: when the key can try again, from the rate limit. */
  retryAfterSeconds?: number
}

type AuthErrorBody = { code?: unknown; details?: { tryAgainIn?: unknown } }

/** Our reason for each error code of `verifyApiKey`. */
function refusalReason(code: unknown): string {
  switch (code) {
    case "KEY_EXPIRED":
      return "expired"
    case "KEY_DISABLED":
      return "disabled"
    case "RATE_LIMITED":
    case "USAGE_EXCEEDED":
      return "rate_limited"
    default:
      return "invalid"
  }
}

/**
 * A refusal with the key id when the key row is still there. A rate limit
 * (not a used-up key) tells in milliseconds when the key can try again.
 */
async function apiKeyRefusal(
  body: AuthErrorBody | undefined,
  apiKey: string,
): Promise<OrgApiKeyRefusal> {
  const reason = refusalReason(body?.code)
  const tryAgainIn =
    body?.code === "RATE_LIMITED" ? body.details?.tryAgainIn : undefined
  return {
    reason,
    keyId:
      reason === "disabled" || reason === "rate_limited"
        ? await refusedKeyId(apiKey)
        : undefined,
    retryAfterSeconds:
      typeof tryAgainIn === "number" && Number.isFinite(tryAgainIn)
        ? Math.max(1, Math.ceil(tryAgainIn / 1000))
        : undefined,
  }
}

/**
 * The refusal of a personal key from the error of `getSession`, or undefined
 * when the error does not tell why (an unknown key, or an organization key).
 */
async function personalApiKeyRefusal(
  err: unknown,
  apiKey: string,
): Promise<OrgApiKeyRefusal | undefined> {
  const body = (err as { body?: AuthErrorBody } | null)?.body
  return refusalReason(body?.code) === "invalid"
    ? undefined
    : apiKeyRefusal(body, apiKey)
}

/**
 * The id of a refused key, found by the hash of the key value. `verifyApiKey`
 * does not return the key of a refusal. An expired key is already deleted, and
 * an unknown key has no row, so only a disabled or limited key has an id.
 */
async function refusedKeyId(apiKey: string): Promise<string | undefined> {
  try {
    const [row] = await getSystemDb()
      .select({ id: apikeys.id })
      .from(apikeys)
      .where(eq(apikeys.key, await defaultKeyHasher(apiKey)))
      .limit(1)
    return row?.id
  } catch {
    return undefined
  }
}

/** One wide event for a refused API key: the reason, and the key id when known. */
function recordApiKeyRefusal(refusal: OrgApiKeyRefusal) {
  applyAttribution({ "ctxpipe.api_key.id": refusal.keyId })
  recordApiKeyEvent({
    step: "api_key.refused",
    outcome: "refused",
    reason: refusal.reason,
    apiKey: {},
  })
}

async function verifyOrgApiKey(
  apiKey: string,
): Promise<
  | { orgApiKey: NonNullable<AppEnv["Variables"]["orgApiKey"]> }
  | { refusal: OrgApiKeyRefusal }
> {
  // Count the key before Better Auth checks it, as the before hook does for
  // a personal key (`config.ts`). A server call to verify has no path, so
  // that hook cannot tell it.
  const limited = await limitApiKey(apiKey)
  if (limited) {
    return {
      refusal: {
        reason: "rate_limited",
        keyId: limited.keyId,
        retryAfterSeconds: Math.ceil(limited.retryAfterMs / 1000),
      },
    }
  }
  const verified = await getAuth()
    .api.verifyApiKey({ body: { key: apiKey } })
    .catch((err: unknown) => {
      getLogger().error(
        err instanceof Error ? err : new Error(String(err), { cause: err }),
        { reason: "org_api_key_verify" },
      )
      return null
    })

  if (!verified?.valid || !verified.key) {
    return {
      refusal: await apiKeyRefusal(verified?.error ?? undefined, apiKey),
    }
  }
  if (verified.key.configId !== "organization" || !verified.key.referenceId) {
    return { refusal: { reason: "not_org_key", keyId: verified.key.id } }
  }
  // A banned user acts with no key that the user made (`ban.ts`).
  if (await isOrgApiKeyMakerBanned(verified.key.id)) {
    return { refusal: { reason: "maker_banned", keyId: verified.key.id } }
  }

  return {
    orgApiKey: {
      id: verified.key.id,
      orgId: verified.key.referenceId,
      configId: verified.key.configId,
    },
  }
}

/**
 * Personal or org API key presented as `Authorization: Bearer <key>` (MCP
 * hosts that cannot set `x-api-key`, e.g. CodeRabbit). Tries user session first
 * (`enableSessionForAPIKeys`), then org-owned verify.
 */
async function resolveBearerApiKeyAuth(
  apiKey: string,
): Promise<BearerApiKeyAuthResult> {
  const auth = getAuth()
  const apiKeyHeaders = new Headers({ "x-api-key": apiKey })

  try {
    const authSession = await auth.api.getSession({ headers: apiKeyHeaders })
    if (authSession?.user && authSession?.session) {
      return {
        kind: "user",
        user: authSession.user,
        session: authSession.session,
        personalApiKeyId: authSession.session.id,
      }
    }
  } catch (err) {
    const refusal = await personalApiKeyRefusal(err, apiKey)
    if (refusal) return { kind: "invalid", refusal }
    // Org keys cannot mock a user session; fall through to verifyApiKey.
  }

  const resolved = await verifyOrgApiKey(apiKey)
  return "orgApiKey" in resolved
    ? { kind: "org", orgApiKey: resolved.orgApiKey }
    : { kind: "invalid", refusal: resolved.refusal }
}

/**
 * Verify an org-owned `x-api-key` without fabricating a user session.
 * User keys still authenticate via {@link withCookieAuth} (`getSession`).
 * Mount only on `/mcp` — REST already 401s with no user session, and verifying
 * here would count against the org key's rate limit.
 */
export const withOrgApiKeyAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("user") || c.get("session") || c.get("orgApiKey")) return next()
  const apiKey = c.req.header("x-api-key")?.trim()
  if (!apiKey) return next()

  const resolved = await verifyOrgApiKey(apiKey)
  if ("refusal" in resolved) {
    recordApiKeyRefusal(resolved.refusal)
    return apiKeyRefusedResponse(c, resolved.refusal)
  }

  c.set("orgApiKey", resolved.orgApiKey)
  applyPrincipalAttribution(c, "org_key")
  return next()
}

/**
 * The grant reference of a JWT access token: the grant id claim, else the
 * legacy org id claim, else null. `false` when a claim is present but invalid.
 */
function readOAuthReferenceClaim(
  payload: Record<string, unknown>,
): string | null | false {
  for (const claim of [OAUTH_GRANT_CLAIM, OAUTH_ORGANIZATION_CLAIM]) {
    const value = payload[claim]
    if (value === undefined) continue
    return typeof value === "string" && value.length > 0 ? value : false
  }
  return null
}

/**
 * False for a JWT access token of a connection that the user revoked. The org
 * set of a grant id does this for each call. A JWT with no client and no
 * reference is from no connection.
 */
async function isConnectionInPlace(
  userId: string,
  clientId: string | null,
  referenceId: string | null,
): Promise<boolean> {
  if (referenceId && isOAuthGrantId(referenceId)) return true
  if (!clientId) return referenceId === null
  return isLegacyConnectionLive({ userId, clientId, referenceId })
}

async function authenticateBearer(
  c: Context<AppEnv>,
  next: Next,
  allowApiKeyFallback: boolean,
) {
  const authorization = c.req.header("authorization")
  const accessToken = authorization?.startsWith("Bearer ")
    ? authorization.replace("Bearer ", "").trim()
    : null
  if (!accessToken) return next()

  // Better Auth's oauthProvider only issues JWT access tokens when the client
  // sends the RFC 8707 `resource` parameter (`index.mjs:411`). MCP clients like
  // CodeRabbit omit it, so we get an opaque random string instead. JWTs have
  // three `.`-separated base64url segments; anything else is opaque OAuth,
  // then a Better Auth session token, then (on MCP only) a personal/org API key.
  if (accessToken.split(".").length !== 3) {
    const opaque = await resolveOpaqueAccessToken(accessToken)
    if (opaque) {
      const banned = refuseBannedUser(c, opaque.user)
      if (banned) return banned
      c.set("personalApiKeyId", null)
      c.set("session", opaque.session)
      c.set("user", opaque.user)
      c.set("oauthReferenceId", opaque.oauthReferenceId)
      c.set("oauthClientId", opaque.oauthClientId)
      c.set("oauthScopes", opaque.oauthScopes)
      applyPrincipalAttribution(c, "oauth")
      return next()
    }
    const sessionResolved = await resolveSessionToken(accessToken)
    if (sessionResolved) {
      const banned = refuseBannedUser(c, sessionResolved.user)
      if (banned) return banned
      c.set("personalApiKeyId", null)
      c.set("session", sessionResolved.session)
      c.set("user", sessionResolved.user)
      applyPrincipalAttribution(c, "session_token")
      return next()
    }

    if (allowApiKeyFallback) {
      const apiKeyAuth = await resolveBearerApiKeyAuth(accessToken)
      if (apiKeyAuth.kind === "user") {
        const banned = refuseBannedUser(c, apiKeyAuth.user)
        if (banned) return banned
        c.set("user", apiKeyAuth.user)
        c.set("session", apiKeyAuth.session)
        c.set("personalApiKeyId", apiKeyAuth.personalApiKeyId)
        applyPrincipalAttribution(c, "bearer_key")
        return next()
      }
      if (apiKeyAuth.kind === "org") {
        c.set("personalApiKeyId", null)
        c.set("orgApiKey", apiKeyAuth.orgApiKey)
        applyPrincipalAttribution(c, "bearer_key")
        return next()
      }
      // An unknown token can be an OAuth token that expired (a client
      // refreshes it after this 401), so only a known key is a key refusal.
      if (apiKeyAuth.refusal.reason !== "invalid") {
        recordApiKeyRefusal(apiKeyAuth.refusal)
        // A Bearer caller gets the text of an unknown token, so the 401 does
        // not say that the key exists.
        return apiKeyRefusedResponse(
          c,
          apiKeyAuth.refusal,
          "The access token could not be validated",
        )
      }
    }

    logBearerAuthFailure(new Error("Opaque access token not recognized"))
    return unauthorized(
      c,
      "token_not_recognized",
      "The access token could not be validated",
    )
  }

  const auth = getAuth()
  const authBaseUrl = c.var.env.AUTH_BASE_URL
  const defaultAuthIssuer = new URL(
    "/.auth/api/v1/auth",
    authBaseUrl,
  ).toString()
  const allowedIssuers = c.var.env.AUTH_ISSUER
    ? [c.var.env.AUTH_ISSUER, defaultAuthIssuer]
    : [defaultAuthIssuer]
  const audience = [authBaseUrl, `${authBaseUrl}/mcp`]
  const verifyOpts = {
    issuer: allowedIssuers,
    audience,
    clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
  }

  let tokenSessionId: string | null = null
  let kid: string | undefined
  try {
    const header = decodeProtectedHeader(accessToken)
    if (typeof header.kid === "string") kid = header.kid
  } catch {
    // ignore — jwtVerify will fail with a clear error
  }

  const [jwks, jwksErr] = await resolveJwks(auth, authBaseUrl, false)
    .then((jwks) => [jwks, undefined] as const)
    .catch((err: unknown) => [undefined, err] as const)

  if (jwksErr || !jwks) {
    logBearerAuthFailure(jwksErr, { kid })
    return unauthorized(
      c,
      "jwks_unavailable",
      "The access token could not be validated",
    )
  }

  let [payload, verifyErr] = await jwtVerify(
    accessToken,
    createLocalJWKSet(jwks),
    verifyOpts,
  )
    .then(({ payload }) => [payload, undefined] as const)
    .catch((err: unknown) => [undefined, err] as const)

  if (verifyErr) {
    const code = (verifyErr as { code?: string }).code
    if (code === "ERR_JWT_EXPIRED") {
      logBearerAuthFailure(verifyErr, { kid })
      return unauthorized(c, "token_expired", "The access token expired")
    }
    if (!isLikelyJwksKeyProblem(verifyErr)) {
      logBearerAuthFailure(verifyErr, { kid })
      return unauthorized(
        c,
        "token_claims_invalid",
        "The access token could not be validated",
      )
    }
    invalidateJwksCache()
    const [jwks2, jwks2Err] = await resolveJwks(auth, authBaseUrl, true)
      .then((jwks) => [jwks, undefined] as const)
      .catch((err: unknown) => [undefined, err] as const)
    if (jwks2Err || !jwks2) {
      logBearerAuthFailure(jwks2Err, { kid })
      return unauthorized(
        c,
        "jwks_unavailable",
        "The access token could not be validated",
      )
    }
    ;[payload, verifyErr] = await jwtVerify(
      accessToken,
      createLocalJWKSet(jwks2),
      verifyOpts,
    )
      .then(({ payload }) => [payload, undefined] as const)
      .catch((err: unknown) => [undefined, err] as const)
    if (verifyErr) {
      logBearerAuthFailure(verifyErr, { kid })
      return unauthorized(
        c,
        "token_signature_invalid",
        "The access token could not be validated",
      )
    }
  }

  if (!payload) {
    return unauthorized(
      c,
      "token_signature_invalid",
      "The access token could not be validated",
    )
  }

  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    return unauthorized(
      c,
      "token_subject_invalid",
      "The access token subject is invalid",
    )
  }
  // A key-bound (DPoP) token needs a proof of the key on each request, and
  // ctxpipe checks none. Refuse it, so a stolen token is not a bearer token.
  if (payload.cnf !== undefined) {
    return unauthorized(
      c,
      "token_binding_unsupported",
      "Key-bound access tokens are not supported",
    )
  }
  const oauthReferenceClaim = readOAuthReferenceClaim(payload)
  if (oauthReferenceClaim === false) {
    return unauthorized(
      c,
      "token_organization_invalid",
      "The access token organization is invalid",
    )
  }
  tokenSessionId =
    typeof payload.sid === "string" && payload.sid.length > 0
      ? payload.sid
      : null

  // offline_access refresh grants may outlive the browser session. Resolve
  // the still-active user even when the original session has been deleted.
  const tokenSessionContext = await resolveBearerPrincipal(
    payload.sub,
    tokenSessionId,
  )

  if (tokenSessionContext) {
    const banned = refuseBannedUser(c, tokenSessionContext.user)
    if (banned) return banned
    // No row can revoke a JWT: a ban sets a time before which none counts.
    if (await isTokenRevoked(tokenSessionContext.user.id, payload.iat))
      return unauthorized(c, "token_revoked", "The access token was revoked")
    const clientIdClaim = payload.client_id ?? payload.azp
    const clientId =
      typeof clientIdClaim === "string" && clientIdClaim.length > 0
        ? clientIdClaim
        : null
    if (
      !(await isConnectionInPlace(
        tokenSessionContext.user.id,
        clientId,
        oauthReferenceClaim,
      ))
    )
      return unauthorized(c, "token_revoked", "The access token was revoked")
    c.set("personalApiKeyId", null)
    c.set("session", tokenSessionContext.session)
    c.set("user", tokenSessionContext.user)
    c.set("oauthReferenceId", oauthReferenceClaim)
    c.set(
      "oauthScopes",
      typeof payload.scope === "string" ? payload.scope.split(" ") : [],
    )
    if (clientId) c.set("oauthClientId", clientId)
    applyPrincipalAttribution(c, "oauth")
    return next()
  }

  logBearerAuthFailure(
    new Error(
      tokenSessionId
        ? "Bearer JWT session id not found"
        : "Bearer JWT subject has no resolvable session",
    ),
    { kid },
  )
  return unauthorized(
    c,
    "token_session_not_found",
    "The access token could not be validated",
  )
}

/** OAuth Bearer authentication shared by REST and MCP routes. */
export const withBearerAuth: MiddlewareHandler<AppEnv> = (c, next) =>
  authenticateBearer(c, next, false)

/**
 * OAuth Bearer authentication with an MCP-only API-key fallback for hosts that
 * cannot set `x-api-key`. Opaque OAuth access tokens always take precedence.
 */
export const withMcpBearerAuth: MiddlewareHandler<AppEnv> = (c, next) =>
  authenticateBearer(c, next, true)

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const orgApiKey = c.get("orgApiKey")
  if (orgApiKey) {
    if (!isMcpRequestPath(c.req.path)) {
      recordApiKeyEvent({
        step: "api_key.refused",
        outcome: "refused",
        reason: "mcp_only",
        apiKey: {},
      })
      return c.json(
        { error: "Unauthorized" },
        401,
        wwwAuthenticateForMcpRoute(c, "Authentication required"),
      )
    }
    return next()
  }

  // A personal API key is read-only (see write-grant.ts). Outside /mcp it
  // reads; every other method gets 403 before the route.
  if (
    c.get("personalApiKeyId") &&
    !isMcpRequestPath(c.req.path) &&
    !["GET", "HEAD", "OPTIONS"].includes(c.req.method)
  ) {
    recordApiKeyEvent({
      step: "api_key.read_only",
      outcome: "refused",
      reason: "read_only",
      apiKey: {},
    })
    return c.json(
      {
        error:
          "API keys are read-only. Sign in, or use an OAuth token with the ctxpipe:write scope.",
        code: "write_grant_required",
      },
      403,
    )
  }

  const hasValidOfflineMcpBearer =
    Boolean(c.get("user")) &&
    isMcpRequestPath(c.req.path) &&
    requestHasBearerCredential(c.req.raw)
  if (!c.get("user") || (!c.get("session") && !hasValidOfflineMcpBearer)) {
    getLogger().warn("Unauthorized because of no session")
    const mcpKind: WwwAuthMcpKind =
      isMcpRequestPath(c.req.path) && !requestHasBearerCredential(c.req.raw)
        ? "discovery"
        : "invalid_token"
    return unauthorized(c, "no_session", "Authentication required", mcpKind)
  }
  return next()
}

export async function hasOrgAdminOrOwnerRole(input: {
  headers: Headers
  orgId: string
}): Promise<boolean> {
  try {
    const result = await getAuth().api.getActiveMemberRole({
      headers: input.headers,
      query: { organizationId: input.orgId },
    })
    return result.role === "admin" || result.role === "owner"
  } catch {
    return false
  }
}

/** Use after {@link requireAuth} and {@link withNetworkOrgContext}. Requires an org admin or owner session (Better Auth organization plugin); an API key gets 403. */
export const requireOrgAdminOrOwner: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  const user = c.get("user")
  const orgId = c.get("orgId")
  // Better Auth gives a personal API key a session with the user's role, so
  // the role check alone would let the key through.
  if (!user?.id || !orgId) {
    applyAttribution({ "ctxpipe.auth.refusal_reason": "not_org_admin" })
    return c.json({ error: "Forbidden" }, 403)
  }
  if (c.get("personalApiKeyId") || c.get("orgApiKey")) {
    applyAttribution({ "ctxpipe.auth.refusal_reason": "api_key_not_allowed" })
    return c.json({ error: "Forbidden" }, 403)
  }
  if (
    await hasOrgAdminOrOwnerRole({
      headers: c.req.raw.headers,
      orgId,
    })
  ) {
    return next()
  }
  applyAttribution({ "ctxpipe.auth.refusal_reason": "not_org_admin" })
  return c.json({ error: "Forbidden" }, 403)
}

export const withNetworkOrgContext: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  // REST routes take the org from the URL. `/mcp` does not use this
  // middleware: MCP read tools name the org in their `org` argument.
  const rawOrgSlug = c.req.param("orgSlug") ?? c.req.query("orgSlug")
  const result = await resolveCallOrg(callPrincipalFromContext(c), rawOrgSlug)
  if (!result.ok && result.error === "org_required") {
    return c.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message:
            "Name an organization: use /mcp?orgSlug=<orgSlug>. Reconnect ctxpipe to select one organization instead.",
        },
        id: null,
      },
      400,
    )
  }
  if (!result.ok) {
    applyAttribution({ "ctxpipe.auth.refusal_reason": result.error })
    getLogger().warn("The organization of the request was not found", {
      reason: result.error,
    })
    return c.json({ error: "Not found" }, 404)
  }
  return bindRequestOrg(c, result.org, next)
}

/**
 * Make `org` the org of the request: the Hono variables, the org context
 * for short org SQL, and the request attribution. Do not hold a request-wide
 * transaction across HTTP, MCP, or sandbox I/O — those gateways call `assertNotInOrgDbContext()`.
 */
function bindRequestOrg(c: Context<AppEnv>, org: OrgContext, next: Next) {
  c.set("orgSlug", org.slug)
  c.set("orgId", org.id)
  applyAttribution({
    "ctxpipe.org.id": org.id,
    "ctxpipe.org.slug": org.slug,
  })
  return withOrgIdContext({ id: org.id, slug: org.slug }, () => next())
}

type OrgContext = { id: string; slug: string }
export const orgIdStorage = new AsyncLocalStorage<OrgContext>()

export function withOrgIdContext<T>(
  org: OrgContext,
  handler: () => Promise<T>,
) {
  return orgIdStorage.run(org, async () => handler())
}
