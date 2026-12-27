import { z } from "zod"

import type { Env } from "../../config/env.js"
import { assertNotInOrgDbContext } from "../../db/client.js"
import type { MicrosoftConnectionType } from "../../models/microsoft-connector.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import { pkceCookie, pkceVerifierFromHeader } from "../connectors/oauth/pkce.js"
import { connectorOAuthState } from "../connectors/oauth/state.js"

/*
 * The sign-in with Microsoft Entra ID (ADR-089), with the authorization code
 * flow of the v2.0 endpoints
 * (https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).
 */

/** What one connector gives to the shared sign-in. */
export type MicrosoftProvider = {
  type: MicrosoftConnectionType
  /** The product name that people see. */
  label: string
  /** The API that the access tokens are for: its Entra id or its URI. */
  resource: string
  /** The delegated permissions of the resource. */
  permissions: readonly string[]
  /** Set when the connector needs more settings than the Entra app. */
  isConfigured?: (env: Env) => boolean
}

type MicrosoftApp = {
  clientId: string
  clientSecret: string
  /** Set when only this tenant can connect. */
  tenantId: string | null
}

/** The Entra app of this deployment, or null when a setting is missing. */
export function microsoftApp(env: Env): MicrosoftApp | null {
  return env.MICROSOFT_ENTRA_CLIENT_ID && env.MICROSOFT_ENTRA_CLIENT_SECRET
    ? {
        clientId: env.MICROSOFT_ENTRA_CLIENT_ID,
        clientSecret: env.MICROSOFT_ENTRA_CLIENT_SECRET,
        tenantId: env.MICROSOFT_ENTRA_TENANT_ID ?? null,
      }
    : null
}

/** The Entra app, or null when the deployment cannot offer this connector. */
export const microsoftAppOf = (provider: MicrosoftProvider, env: Env) =>
  provider.isConfigured?.(env) === false ? null : microsoftApp(env)

/**
 * `organizations` accepts the accounts of each tenant, and no personal
 * Microsoft account.
 */
const endpoint = (tenantId: string | null, name: "authorize" | "token") =>
  `https://login.microsoftonline.com/${tenantId ?? "organizations"}/oauth2/v2.0/${name}`

const redirectUri = (provider: MicrosoftProvider, env: Env) =>
  `${env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/integrations/${provider.type}/callback`

const cookieName = (provider: MicrosoftProvider) =>
  `${provider.type.replaceAll("-", "_")}_pkce`

export const microsoftOAuthState = (provider: MicrosoftProvider) =>
  connectorOAuthState(provider.type)

export const microsoftPkceCookie = (provider: MicrosoftProvider, env: Env) =>
  pkceCookie(cookieName(provider), redirectUri(provider, env))

export const microsoftPkceVerifier = (
  provider: MicrosoftProvider,
  cookieHeader: string | undefined,
  nonce: string,
) => pkceVerifierFromHeader(cookieName(provider), cookieHeader, nonce)

/**
 * The access token is for one resource. `openid` and `profile` give the
 * tenant and the person, and `offline_access` gives the refresh token.
 */
const scopeOf = ({ resource, permissions }: MicrosoftProvider) =>
  [
    ...permissions.map((permission) => `${resource}/${permission}`),
    "openid",
    "profile",
    "offline_access",
  ].join(" ")

export function microsoftAuthorizeUrl(input: {
  provider: MicrosoftProvider
  env: Env
  app: MicrosoftApp
  state: string
  codeChallenge: string
}): string {
  const { provider, app } = input
  const url = new URL(endpoint(app.tenantId, "authorize"))
  url.search = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: redirectUri(provider, input.env),
    response_type: "code",
    response_mode: "query",
    scope: scopeOf(provider),
    prompt: "select_account",
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  }).toString()
  return url.toString()
}

/**
 * Microsoft refuses the refresh token: it ended, an admin or the person took
 * the access away, or the tenant asks for a new sign-in.
 */
export class MicrosoftRevokedError extends Error {
  constructor() {
    super("Microsoft does not accept the access of this connection any more")
    this.name = "MicrosoftRevokedError"
  }
}

/** Microsoft gave less access than the connector needs. */
export class MicrosoftMissingAccessError extends Error {
  constructor(permissions: readonly string[]) {
    super(
      `Microsoft did not give ctxpipe all the access that it needs. Missing: ${permissions.join(", ")}.`,
    )
    this.name = "MicrosoftMissingAccessError"
  }
}

const tokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().optional(),
  expires_in: z.number().positive(),
  scope: z.string(),
})

/** One request to the token endpoint. An error holds only short codes. */
async function tokenRequest(
  app: MicrosoftApp,
  tenantId: string | null,
  body: Record<string, string>,
): Promise<unknown> {
  assertNotInOrgDbContext()
  const response = await fetch(endpoint(tenantId, "token"), {
    method: "POST",
    // A redirect must not take the client secret to another host.
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({
      ...body,
      client_id: app.clientId,
      client_secret: app.clientSecret,
    }),
  })
  if (!response.ok) {
    // Only the short codes. The description can name the person.
    const { error, error_codes } = z
      .object({
        error: z
          .string()
          .regex(/^[a-z_]{1,60}$/)
          .catch("unknown"),
        error_codes: z.array(z.number()).catch([]),
      })
      .catch({ error: "unknown", error_codes: [] })
      .parse(await readBoundedJson(response, 64 * 1024).catch(() => null))
    // Only a new sign-in of a person can fix these.
    if (
      [
        "invalid_grant",
        "interaction_required",
        "consent_required",
        "login_required",
      ].includes(error)
    )
      throw new MicrosoftRevokedError()
    throw new Error(
      `The Microsoft token request failed (${[response.status, error, ...error_codes].join(" ")})`,
    )
  }
  return readBoundedJson(response, 256 * 1024)
}

/**
 * A token of the app alone, for one resource in one tenant, with the client
 * credentials flow
 * (https://learn.microsoft.com/en-us/graph/auth-v2-service#4-request-an-access-token).
 */
export async function requestMicrosoftAppToken(input: {
  app: MicrosoftApp
  tenantId: string
  resource: string
}): Promise<{ accessToken: string; expiresAt: number }> {
  const answer = z
    .object({
      access_token: z.string().min(1),
      expires_in: z.number().positive(),
    })
    .parse(
      await tokenRequest(input.app, input.tenantId, {
        grant_type: "client_credentials",
        scope: `${input.resource}/.default`,
      }),
    )
  return {
    accessToken: answer.access_token,
    expiresAt: Date.now() + answer.expires_in * 1000,
  }
}

async function requestTokens(
  provider: MicrosoftProvider,
  app: MicrosoftApp,
  tenantId: string | null,
  body: Record<string, string>,
) {
  const answer = tokenAnswerSchema.parse(
    await tokenRequest(app, tenantId, { ...body, scope: scopeOf(provider) }),
  )
  // Microsoft can write the resource in another form, so only the last part
  // of each scope counts.
  const granted = new Set(
    answer.scope.split(" ").map((scope) => scope.split("/").at(-1)),
  )
  const missing = provider.permissions.filter(
    (permission) => !granted.has(permission),
  )
  if (missing.length) throw new MicrosoftMissingAccessError(missing)
  return {
    accessToken: answer.access_token,
    refreshToken: answer.refresh_token ?? null,
    accessTokenExpiresAt: new Date(
      Date.now() + answer.expires_in * 1000,
    ).toISOString(),
    idToken: answer.id_token,
  }
}

/**
 * The person of an ID token. The token comes straight from Microsoft over
 * TLS, so its signature needs no check (OpenID Connect Core, 3.1.3.7). `tid`
 * and `oid` never change for an account; a name or an address can.
 */
function accountOf(idToken: string | undefined, app: MicrosoftApp) {
  const claims = z
    .object({
      aud: z.literal(app.clientId),
      tid: z.guid(),
      oid: z.guid(),
      name: z.string().optional(),
    })
    .parse(
      JSON.parse(
        Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString(
          "utf8",
        ) || "null",
      ),
    )
  if (app.tenantId && claims.tid.toLowerCase() !== app.tenantId)
    throw new Error("Microsoft signed in an account of another tenant")
  return {
    tenantId: claims.tid.toLowerCase(),
    accountId: claims.oid.toLowerCase(),
    name: claims.name ?? null,
  }
}

export async function exchangeMicrosoftCode(input: {
  provider: MicrosoftProvider
  env: Env
  app: MicrosoftApp
  code: string
  codeVerifier: string
}) {
  const { app, provider } = input
  const { refreshToken, idToken, ...tokens } = await requestTokens(
    provider,
    app,
    app.tenantId,
    {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: redirectUri(provider, input.env),
    },
  )
  // Without it, the connection stops after about one hour.
  if (!refreshToken) throw new Error("Microsoft gave no refresh token")
  return {
    tokens: { ...tokens, refreshToken },
    account: accountOf(idToken, app),
  }
}

/** A refresh at the tenant of the connection gives a token of that tenant. */
export async function refreshMicrosoftTokens(input: {
  provider: MicrosoftProvider
  app: MicrosoftApp
  tenantId: string
  refreshToken: string
}) {
  const { idToken: _idToken, ...tokens } = await requestTokens(
    input.provider,
    input.app,
    input.tenantId,
    { grant_type: "refresh_token", refresh_token: input.refreshToken },
  )
  return tokens
}
