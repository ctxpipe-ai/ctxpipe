import { z } from "zod"

import type { Env } from "../../config/env.js"
import { assertNotInOrgDbContext } from "../../db/client.js"
import { readBoundedJson } from "../connectors/bounded-json.js"
import { pkceCookie, pkceVerifierFromHeader } from "../connectors/oauth/pkce.js"
import { connectorOAuthState } from "../connectors/oauth/state.js"
import { TOKEN_REQUEST_MAX_MS } from "../connectors/oauth/token-request.js"

/**
 * The only scope of the connector (ADR-086): the files that a person picked
 * for this app. Google does not ask for a security assessment for it.
 */
const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"

export type GoogleDriveApp = {
  clientId: string
  clientSecret: string
  /** The browser key of the Google Picker. It is not a secret. */
  pickerApiKey: string
  /** The number of the Google Cloud project, which the Picker needs. */
  projectNumber: string
}

/**
 * The Google app of this deployment, or null when a setting is missing. A
 * Google client id starts with the number of its Cloud project.
 */
export function googleDriveApp(env: Env): GoogleDriveApp | null {
  const projectNumber = /^(\d+)-/.exec(env.GOOGLE_DRIVE_CLIENT_ID ?? "")?.[1]
  return env.GOOGLE_DRIVE_CLIENT_ID &&
    env.GOOGLE_DRIVE_CLIENT_SECRET &&
    env.GOOGLE_DRIVE_PICKER_API_KEY &&
    projectNumber
    ? {
        clientId: env.GOOGLE_DRIVE_CLIENT_ID,
        clientSecret: env.GOOGLE_DRIVE_CLIENT_SECRET,
        pickerApiKey: env.GOOGLE_DRIVE_PICKER_API_KEY,
        projectNumber,
      }
    : null
}

function googleDriveRedirectUri(env: Env): string {
  return `${env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/integrations/google-drive/callback`
}

export const googleDriveOAuthState = connectorOAuthState("google-drive")

const PKCE_COOKIE = "google_drive_pkce"

export const googleDrivePkceCookie = (env: Env) =>
  pkceCookie(PKCE_COOKIE, googleDriveRedirectUri(env))

export const googleDrivePkceVerifier = (
  cookieHeader: string | undefined,
  nonce: string,
) => pkceVerifierFromHeader(PKCE_COOKIE, cookieHeader, nonce)

export function googleDriveAuthorizeUrl(input: {
  env: Env
  app: GoogleDriveApp
  state: string
  codeChallenge: string
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth")
  url.search = new URLSearchParams({
    client_id: input.app.clientId,
    redirect_uri: googleDriveRedirectUri(input.env),
    response_type: "code",
    scope: GOOGLE_DRIVE_SCOPE,
    access_type: "offline",
    // Google gives a refresh token only with a new consent.
    prompt: "select_account consent",
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  }).toString()
  return url.toString()
}

/** The person or an admin took the access away, or the refresh token ended. */
export class GoogleDriveRevokedError extends Error {
  constructor() {
    super("Google does not accept the access of this connection any more")
    this.name = "GoogleDriveRevokedError"
  }
}

/** Google gave another access than the one that the connector asks for. */
export class GoogleDriveMissingAccessError extends Error {
  constructor() {
    super(
      "Google did not give ctxpipe access to only the files that you pick. Connect again, and allow the access.",
    )
    this.name = "GoogleDriveMissingAccessError"
  }
}

const tokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
})

async function requestTokens(
  app: GoogleDriveApp,
  body: Record<string, string>,
) {
  assertNotInOrgDbContext()
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    // A redirect must not take the client secret to another host.
    redirect: "error",
    signal: AbortSignal.timeout(TOKEN_REQUEST_MAX_MS),
    body: new URLSearchParams({
      ...body,
      client_id: app.clientId,
      client_secret: app.clientSecret,
    }),
  })
  if (!response.ok) {
    const { error } = z
      .object({ error: z.string().max(100).catch("unknown") })
      .catch({ error: "unknown" })
      .parse(await readBoundedJson(response, 64 * 1024).catch(() => null))
    if (error === "invalid_grant") throw new GoogleDriveRevokedError()
    throw new Error(
      `The Google token request failed (${response.status} ${error})`,
    )
  }
  const answer = tokenAnswerSchema.parse(
    await readBoundedJson(response, 64 * 1024),
  )
  // The browser gets this token, so a broader one is refused too. Without the
  // field, the access is the one that the request asked for (RFC 6749, 5.1).
  if ((answer.scope ?? GOOGLE_DRIVE_SCOPE) !== GOOGLE_DRIVE_SCOPE)
    throw new GoogleDriveMissingAccessError()
  return {
    accessToken: answer.access_token,
    refreshToken: answer.refresh_token ?? null,
    accessTokenExpiresAt: new Date(
      Date.now() + answer.expires_in * 1000,
    ).toISOString(),
  }
}

export async function exchangeGoogleDriveCode(input: {
  env: Env
  app: GoogleDriveApp
  code: string
  codeVerifier: string
}) {
  const { refreshToken, ...tokens } = await requestTokens(input.app, {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: googleDriveRedirectUri(input.env),
  })
  // Without it, the connection stops after one hour.
  if (!refreshToken) throw new Error("Google gave no refresh token")
  return { ...tokens, refreshToken }
}

export function refreshGoogleDriveTokens(
  app: GoogleDriveApp,
  refreshToken: string,
) {
  return requestTokens(app, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  })
}
