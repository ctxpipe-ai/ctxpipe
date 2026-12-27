import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { parseEnv } from "../../config/env.js"
import {
  exchangeGoogleDriveCode,
  GoogleDriveMissingAccessError,
  GoogleDriveRevokedError,
  googleDriveApp,
  googleDriveAuthorizeUrl,
  refreshGoogleDriveTokens,
} from "./oauth.js"

const settings = {
  DATABASE_URL: "postgres://localhost/unused",
  AUTH_SECRET: "a-made-up-secret-with-32-characters",
  GOOGLE_DRIVE_CLIENT_ID: "123456789012-abc.apps.googleusercontent.com",
  GOOGLE_DRIVE_CLIENT_SECRET: "made-up-client-secret",
  GOOGLE_DRIVE_PICKER_API_KEY: "made-up-picker-key",
}
const envWith = (overrides: Record<string, string | undefined> = {}) =>
  parseEnv({ ...settings, ...overrides })

const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const server = setupServer()

function app() {
  const value = googleDriveApp(envWith())
  if (!value) throw new Error("no app")
  return value
}

const exchange = () =>
  exchangeGoogleDriveCode({
    env: envWith(),
    app: app(),
    code: "code-1",
    codeVerifier: "verifier-1",
  })

describe("Google Drive OAuth", () => {
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  afterEach(() => server.resetHandlers())
  afterAll(() => server.close())

  it("takes the project number from the client id", () => {
    expect(app().projectNumber).toBe("123456789012")
  })

  it.each([
    ["GOOGLE_DRIVE_CLIENT_ID", undefined],
    ["GOOGLE_DRIVE_CLIENT_ID", "not-a-google-client-id"],
    ["GOOGLE_DRIVE_CLIENT_SECRET", undefined],
    ["GOOGLE_DRIVE_CLIENT_SECRET", ""],
    ["GOOGLE_DRIVE_PICKER_API_KEY", undefined],
    ["GOOGLE_DRIVE_PICKER_API_KEY", ""],
  ])("is not configured when %s is %j", (name, value) => {
    expect(googleDriveApp(envWith({ [name]: value }))).toBeNull()
  })

  it("asks only for the picked files, with PKCE and a refresh token", () => {
    const url = new URL(
      googleDriveAuthorizeUrl({
        env: envWith(),
        app: app(),
        state: "state-1",
        codeChallenge: "challenge-1",
      }),
    )
    expect(url.origin).toBe("https://accounts.google.com")
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      scope: DRIVE_FILE,
      access_type: "offline",
      code_challenge: "challenge-1",
      code_challenge_method: "S256",
      state: "state-1",
    })
    expect(url.toString()).not.toContain("made-up-client-secret")
  })

  it("exchanges a code for tokens", async () => {
    let body = new URLSearchParams()
    server.use(
      http.post(TOKEN_URL, async ({ request }) => {
        body = new URLSearchParams(await request.text())
        return HttpResponse.json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3599,
          scope: DRIVE_FILE,
        })
      }),
    )
    expect(await exchange()).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
    })
    expect(body.get("code_verifier")).toBe("verifier-1")
  })

  it.each([
    "openid",
    `${DRIVE_FILE} https://www.googleapis.com/auth/drive.readonly`,
  ])("refuses a token with the access %j", async (scope) => {
    server.use(
      http.post(TOKEN_URL, () =>
        HttpResponse.json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3599,
          scope,
        }),
      ),
    )
    await expect(exchange()).rejects.toBeInstanceOf(
      GoogleDriveMissingAccessError,
    )
    await expect(
      refreshGoogleDriveTokens(app(), "refresh-1"),
    ).rejects.toBeInstanceOf(GoogleDriveMissingAccessError)
  })

  it("tells a revoked access from another failure, without the secrets", async () => {
    server.use(
      http.post(TOKEN_URL, () =>
        HttpResponse.json({ error: "invalid_grant" }, { status: 400 }),
      ),
    )
    await expect(
      refreshGoogleDriveTokens(app(), "refresh-1"),
    ).rejects.toBeInstanceOf(GoogleDriveRevokedError)
    server.use(
      http.post(TOKEN_URL, () =>
        HttpResponse.json(
          { error: "invalid_client", error_description: "refresh-1" },
          { status: 401 },
        ),
      ),
    )
    await expect(refreshGoogleDriveTokens(app(), "refresh-1")).rejects.toThrow(
      /^The Google token request failed \(401 invalid_client\)$/,
    )
  })
})
