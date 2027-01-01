import { createHash, randomBytes, randomUUID } from "node:crypto"

import { and, eq, inArray, isNull } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
import type { Workflow } from "openworkflow"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { createApp as createProductApp } from "../app/app.js"
import type { AppEnv } from "../app/env.js"
import { parseEnv } from "../config/env.js"
import { getSystemDb } from "../db/client.js"
import {
  accounts,
  apikeys,
  deviceCodes,
  members,
  oauthAccessTokens,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  sessions,
  users,
} from "../db/schema/auth.js"
import { userTokenCutoffs } from "../db/schema/user_token_cutoffs.js"
import type { AdminRequest } from "../domain/admin-request.js"
import { generateObjectId } from "../lib/id.js"
import {
  adminBanUser,
  adminDeleteUser,
} from "../openworkflow/workflows/admin.js"
import { registerAuthRoutes } from "../routes/auth.js"
import { asOwner } from "../test/as-owner.js"
import { withTestRequestLogger } from "../test/hono-test-logger.js"
import { addOAuthConsent } from "../test/oauth-consent.js"
import { endSessionOfBannedUser } from "./ban.js"
import { DEVICE_LOGIN_CLIENT_ID, getAuth } from "./config.js"
import {
  requireAuth,
  withCookieAuth,
  withMcpBearerAuth,
  withOrgApiKeyAuth,
} from "./withAuth.js"

const REDIRECT_URI = "http://127.0.0.1:4567/callback"
const PASSWORD = "integration-seed-password"

/** The `/mcp` auth chain of the app, with every credential kind, and Better Auth. */
function createApp() {
  const env = parseEnv(process.env as Record<string, string | undefined>)
  const app = new Hono<AppEnv>()
  app.use(contextStorage())
  app.use(withTestRequestLogger)
  app.use(evlog())
  app.use("*", async (c, next) => {
    c.set("env", env)
    c.set("user", null)
    c.set("session", null)
    c.set("oauthReferenceId", null)
    c.set("oauthClientId", null)
    c.set("oauthScopes", null)
    c.set("orgApiKey", null)
    c.set("personalApiKeyId", null)
    c.set("orgSlug", null)
    c.set("orgId", null)
    await next()
  })
  registerAuthRoutes(app)
  app.post(
    "/mcp",
    withMcpBearerAuth,
    withCookieAuth,
    withOrgApiKeyAuth,
    requireAuth,
    (c) =>
      c.json({
        userId: c.get("user")?.id ?? null,
        orgKey: Boolean(c.get("orgApiKey")),
      }),
  )
  return { app, baseUrl: env.AUTH_BASE_URL.replace(/\/$/, "") }
}

/** Run an operator job in the test process, each step at once. */
function runAdminJob<I extends AdminRequest & { params: unknown }, O, R>(
  job: Workflow<I, O, R>,
  params: I["params"],
) {
  return job.fn({
    input: {
      requestId: randomUUID(),
      requestedBy: { kind: "operator", email: "operator@example.com" },
      approvedBy: "approver@example.com",
      params,
    } satisfies AdminRequest & { params: I["params"] } as I,
    step: { run: (_: unknown, work: () => unknown) => work() } as never,
    version: null,
    run: { id: `run_${randomUUID()}` } as never,
  })
}

describe("a ban (Postgres)", () => {
  let seed: SeededOrg
  let app: Hono<AppEnv>
  let baseUrl = ""
  /** Each credential kind of the user, as request headers. */
  const credentials: Record<string, Record<string, string>> = {}
  let refreshToken = ""
  let oauthClientId = ""
  /** The confidential client of the last test, which can introspect. */
  let confidentialClientId = ""
  let deviceCode = ""

  const call = (headers: Record<string, string>) =>
    app.request(`${baseUrl}/mcp`, { method: "POST", headers })

  const setBan = (banned: boolean, banExpires: Date | null = null) =>
    getSystemDb()
      .update(users)
      .set({ banned, banExpires })
      .where(eq(users.id, seed.userId))

  /** A public client, or with `confidential` a client with a secret. */
  async function registerClient(confidential = false) {
    const register = await app.request(
      `${baseUrl}/.auth/api/v1/auth/oauth2/register`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({
          client_name: "Ban test host",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: confidential
            ? "client_secret_post"
            : "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      },
    )
    expect(register.status).toBe(201)
    const body = (await register.json()) as {
      client_id: string
      client_secret?: string
    }
    return { clientId: body.client_id, clientSecret: body.client_secret }
  }

  /** A real authorization code flow: a JWT access token and a refresh token. */
  async function oauthTokens(
    clientId: string,
    { clientSecret, cookie = seed.cookie } = {} as {
      clientSecret?: string
      cookie?: string
    },
  ) {
    const verifier = randomBytes(32).toString("base64url")
    const authorizeUrl = new URL(
      `${baseUrl}/.auth/api/v1/auth/oauth2/authorize`,
    )
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid ctxpipe:read offline_access",
      state: "ban-test",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${baseUrl}/mcp`,
    }).toString()
    const authorize = await app.request(authorizeUrl.toString(), {
      headers: { cookie, origin: baseUrl },
      redirect: "manual",
    })
    let callback = new URL(authorize.headers.get("location") ?? "", baseUrl)
    if (callback.pathname === "/.auth/consent") {
      const consent = await app.request(
        `${baseUrl}/.auth/api/v1/auth/oauth2/consent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
            origin: baseUrl,
            "x-ctxpipe-oauth-organization": seed.orgId,
          },
          body: JSON.stringify({
            accept: true,
            oauth_query: callback.search.slice(1),
          }),
        },
      )
      callback = new URL(((await consent.json()) as { url: string }).url)
    }
    const code = callback.searchParams.get("code")
    if (!code) throw new Error("the authorization flow gave no code")
    const token = await app.request(
      `${baseUrl}/.auth/api/v1/auth/oauth2/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: baseUrl,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret } : {}),
          code_verifier: verifier,
          resource: `${baseUrl}/mcp`,
        }).toString(),
      },
    )
    const body = (await token.json()) as {
      access_token?: string
      refresh_token?: string
    }
    if (!body.access_token || !body.refresh_token)
      throw new Error("the token request gave no tokens")
    return { accessToken: body.access_token, refreshToken: body.refresh_token }
  }

  function refresh() {
    return app.request(`${baseUrl}/.auth/api/v1/auth/oauth2/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: baseUrl,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: oauthClientId,
        resource: `${baseUrl}/mcp`,
      }).toString(),
    })
  }

  /**
   * The user info request with the token in each transport that Better Auth
   * reads: a Bearer header, a header with no scheme, and the body.
   */
  function userInfoTransports(authorization: string) {
    const url = `${baseUrl}/.auth/api/v1/auth/oauth2/userinfo`
    const token = authorization.replace(/^Bearer /, "")
    return [
      () => app.request(url, { headers: { authorization } }),
      () => app.request(url, { headers: { authorization: token } }),
      () =>
        app.request(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ access_token: token }).toString(),
        }),
    ]
  }

  /**
   * Runs `run` while each read of a consent fails: the table has another name.
   * The test files run one after the other, so no other test reads it then.
   */
  async function withFailedConsentReads(run: () => Promise<void>) {
    await asOwner("ALTER TABLE oauth_consents RENAME TO consents_away")
    try {
      await run()
    } finally {
      await asOwner("ALTER TABLE consents_away RENAME TO oauth_consents")
    }
  }

  function signIn() {
    return getAuth().api.signInEmail({
      body: { email: seed.email, password: PASSWORD },
      headers: new Headers({ origin: baseUrl }),
      asResponse: true,
    })
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    seed = await seedOrg()
    ;({ app, baseUrl } = createApp())
    const db = getSystemDb()
    const [session] = await db
      .select({ id: sessions.id, token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, seed.userId))
      .limit(1)
    if (!session) throw new Error("sign-up stored no session")

    ;({ clientId: oauthClientId } = await registerClient())
    const tokens = await oauthTokens(oauthClientId)
    refreshToken = tokens.refreshToken

    // An opaque access token, as an OAuth client without a JWT gets it.
    const opaque = `opaque_${randomUUID()}`
    await addOAuthConsent({
      userId: seed.userId,
      clientId: oauthClientId,
      referenceId: seed.orgId,
    })
    await db.insert(oauthAccessTokens).values({
      id: generateObjectId("oat"),
      token: createHash("sha256").update(opaque).digest("base64url"),
      clientId: oauthClientId,
      sessionId: session.id,
      userId: seed.userId,
      referenceId: seed.orgId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      createdAt: new Date(),
      scopes: ["ctxpipe:read"],
    })

    // A device login of the CLI that the user approved and did not redeem.
    const started = await getAuth().api.deviceCode({
      body: { client_id: DEVICE_LOGIN_CLIENT_ID },
    })
    deviceCode = started.device_code
    const signedIn = new Headers({ cookie: seed.cookie, origin: baseUrl })
    await getAuth().api.deviceVerify({
      query: { user_code: started.user_code },
      headers: signedIn,
    })
    await getAuth().api.deviceApprove({
      body: { userCode: started.user_code },
      headers: signedIn,
    })

    Object.assign(credentials, {
      cookie: { cookie: seed.cookie },
      "personal API key": { "x-api-key": seed.personalApiKey },
      "personal API key as Bearer": {
        authorization: `Bearer ${seed.personalApiKey}`,
      },
      "session token as Bearer": { authorization: `Bearer ${session.token}` },
      "OAuth JWT access token": {
        authorization: `Bearer ${tokens.accessToken}`,
      },
      "OAuth opaque access token": { authorization: `Bearer ${opaque}` },
      "organization API key that the user made": {
        "x-api-key": seed.orgApiKey,
      },
    })
  })

  afterAll(async () => {
    await getSystemDb()
      .delete(oauthClients)
      .where(
        inArray(oauthClients.clientId, [oauthClientId, confidentialClientId]),
      )
    if (seed) await cleanupSeededOrg(seed)
  })

  it("refuses each credential of a banned user on each request, and none after the ban ends", async () => {
    const accepted = async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(credentials).map(async ([kind, headers]) => [
            kind,
            (await call(headers)).status,
          ]),
        ),
      )
    const all = (status: number) =>
      Object.fromEntries(Object.keys(credentials).map((kind) => [kind, status]))
    expect(await accepted()).toEqual(all(200))

    const transports = userInfoTransports(
      credentials["OAuth JWT access token"]?.authorization ?? "",
    )
    for (const transport of transports)
      expect((await transport()).status, "user info").toBe(200)

    // The flag alone, without the job's revocation: the request check.
    await setBan(true)
    expect(await accepted()).toEqual(all(401))
    // Better Auth answers the user info itself.
    for (const transport of transports)
      expect((await transport()).status, "user info").toBe(401)

    await setBan(true, new Date(Date.now() - 1000))
    expect(await accepted()).toEqual(all(200))
    await setBan(false)
  })

  it.each(["OAuth JWT access token", "OAuth opaque access token"])(
    "does not let an %s through when the read of its consent fails",
    async (kind) => {
      const headers = credentials[kind] ?? {}
      const productApp = createProductApp()
      const workspaces = () =>
        productApp.request(`${baseUrl}/${seed.orgSlug}/api/v1/workspaces`, {
          headers,
        })
      expect((await call(headers)).status).toBe(200)
      expect((await workspaces()).status).toBe(200)
      await withFailedConsentReads(async () => {
        expect((await call(headers)).status).toBe(500)
        for (const response of [
          await workspaces(),
          await productApp.request(`${baseUrl}/mcp`, {
            method: "POST",
            headers,
          }),
        ]) {
          expect(response.status).toBe(500)
          expect(await response.json()).toEqual({
            message: "Internal server error",
          })
        }
      })
      expect((await call(headers)).status).toBe(200)
    },
  )

  it("refuses a new session to a banned user, and clears a ban that ended", async () => {
    await setBan(true)
    const refused = await signIn()
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "BANNED_USER" })

    // A session that a sign-in inserts after a ban committed is ended.
    const db = getSystemDb()
    const late = {
      id: generateObjectId("sess"),
      token: randomUUID(),
      userId: seed.userId,
      expiresAt: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }
    await db.insert(sessions).values(late)
    await expect(endSessionOfBannedUser(late)).rejects.toMatchObject({
      body: { code: "BANNED_USER" },
    })
    expect(
      await db.select().from(sessions).where(eq(sessions.id, late.id)),
    ).toEqual([])

    await setBan(true, new Date(Date.now() - 1000))
    expect((await signIn()).status).toBe(200)
    const [user] = await getSystemDb()
      .select({ banned: users.banned, banExpires: users.banExpires })
      .from(users)
      .where(eq(users.id, seed.userId))
    expect(user).toEqual({ banned: false, banExpires: null })
  })

  it("refuses a token to a banned user and revokes the tokens that it gave", async () => {
    // The flag alone: a refresh token that the ban did not revoke.
    await setBan(true)
    const refused = await refresh()
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: "invalid_grant" })
    const live = await getSystemDb()
      .select({ id: oauthRefreshTokens.id })
      .from(oauthRefreshTokens)
      .where(
        and(
          eq(oauthRefreshTokens.userId, seed.userId),
          isNull(oauthRefreshTokens.revoked),
        ),
      )
    expect(live).toEqual([])
    await setBan(false)
  })

  it("the ban job revokes each credential: sessions, keys, OAuth tokens, device logins", async () => {
    // A token that a social provider gave at sign-in.
    const providerAccountId = generateObjectId("acct")
    await getSystemDb()
      .insert(accounts)
      .values({
        id: providerAccountId,
        accountId: `github-${randomUUID()}`,
        providerId: "github",
        userId: seed.userId,
        accessToken: "provider-access-token",
        refreshToken: "provider-refresh-token",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    // A JWT with no live session, as a refresh after a sign-out gives it.
    const fresh = await oauthTokens(oauthClientId)
    await getSystemDb().delete(sessions).where(eq(sessions.userId, seed.userId))
    refreshToken = fresh.refreshToken
    const refreshed = await refresh()
    const { access_token: sessionless } = (await refreshed.json()) as {
      access_token: string
    }
    const offline = userInfoTransports(`Bearer ${sessionless}`)
    for (const transport of offline)
      expect((await transport()).status, "user info").toBe(200)

    await runAdminJob(adminBanUser, { userId: seed.userId, reason: "Test ban" })
    const db = getSystemDb()
    expect(
      await db.select().from(sessions).where(eq(sessions.userId, seed.userId)),
    ).toEqual([])
    // The personal key, and the organization key that the user made.
    const keys = await db
      .select({ configId: apikeys.configId, enabled: apikeys.enabled })
      .from(apikeys)
      .where(inArray(apikeys.referenceId, [seed.userId, seed.orgId]))
      .orderBy(apikeys.configId)
    expect(keys).toEqual([
      { configId: "default", enabled: false },
      { configId: "organization", enabled: false },
    ])
    expect((await call({ "x-api-key": seed.orgApiKey })).status).toBe(401)
    const accessTokens = await db
      .select({ revoked: oauthAccessTokens.revoked })
      .from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.userId, seed.userId))
    const refreshTokens = await db
      .select({ revoked: oauthRefreshTokens.revoked })
      .from(oauthRefreshTokens)
      .where(eq(oauthRefreshTokens.userId, seed.userId))
    for (const rows of [accessTokens, refreshTokens]) {
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((row) => row.revoked !== null)).toBe(true)
    }
    const userAccounts = await db
      .select({
        providerId: accounts.providerId,
        accessToken: accounts.accessToken,
        refreshToken: accounts.refreshToken,
        password: accounts.password,
      })
      .from(accounts)
      .where(eq(accounts.userId, seed.userId))
    expect(
      userAccounts.find((account) => account.providerId === "github"),
    ).toMatchObject({ accessToken: null, refreshToken: null })
    // The password stays: the user signs in with it after an unban.
    expect(
      userAccounts.find((account) => account.providerId === "credential")
        ?.password,
    ).toBeTruthy()
    const [device] = await db
      .select({ status: deviceCodes.status })
      .from(deviceCodes)
      .where(eq(deviceCodes.deviceCode, deviceCode))
    expect(device?.status).toBe("denied")

    // Each way to get a new credential is closed too.
    expect((await refresh()).ok).toBe(false)
    const redeem = await getAuth()
      .api.deviceToken({
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: DEVICE_LOGIN_CLIENT_ID,
        },
      })
      .then(
        () => "redeemed",
        () => "refused",
      )
    expect(redeem).toBe("refused")
    expect((await signIn()).status).toBe(403)

    // After an unban, a JWT from before the ban stays refused; no row can
    // revoke it.
    await setBan(false)
    const jwt = credentials["OAuth JWT access token"]?.authorization ?? ""
    expect((await call({ authorization: jwt })).status).toBe(401)
    // Better Auth's user info reads the token from the header or the body.
    for (const transport of offline)
      expect((await transport()).status, "user info").toBe(401)
    expect((await signIn()).status).toBe(200)
  })

  // The last test: it deletes the user.
  it("refuses a JWT of a deleted user: no user info, and an inactive introspection", async () => {
    // The cutoff of the earlier ban refuses a JWT from the same second.
    await getSystemDb()
      .delete(userTokenCutoffs)
      .where(eq(userTokenCutoffs.userId, seed.userId))
    const signedIn = await signIn()
    const cookie = signedIn.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; ")
    const client = await registerClient(true)
    confidentialClientId = client.clientId
    if (!client.clientSecret) throw new Error("the client has no secret")
    const clientSecret = client.clientSecret
    const { refreshToken: offlineRefresh } = await oauthTokens(
      client.clientId,
      { clientSecret, cookie },
    )
    // A JWT with no session: Better Auth checks it with no read of the user.
    await getSystemDb().delete(sessions).where(eq(sessions.userId, seed.userId))
    const refreshed = await app.request(
      `${baseUrl}/.auth/api/v1/auth/oauth2/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: baseUrl,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: offlineRefresh,
          client_id: client.clientId,
          client_secret: clientSecret,
          resource: `${baseUrl}/mcp`,
        }).toString(),
      },
    )
    const { access_token: sessionless } = (await refreshed.json()) as {
      access_token: string
    }
    const requestIntrospection = () =>
      app.request(`${baseUrl}/.auth/api/v1/auth/oauth2/introspect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: sessionless,
          token_type_hint: "access_token",
          client_id: client.clientId,
          client_secret: clientSecret,
        }).toString(),
      })
    const introspect = async () =>
      (await (await requestIntrospection()).json()) as { active: boolean }
    expect(await introspect()).toMatchObject({ active: true })

    // A failed read of the consent gives no answer about the token.
    const transports = userInfoTransports(`Bearer ${sessionless}`)
    for (const transport of transports)
      expect((await transport()).status, "user info").toBe(200)
    await withFailedConsentReads(async () => {
      for (const request of [...transports, requestIntrospection]) {
        const response = await request()
        expect(response.status).toBe(500)
        const body = await response.text()
        expect(body).not.toContain(seed.userId)
        expect(body).not.toContain(seed.email)
        expect(body).not.toContain('"active":true')
      }
    })
    expect(await introspect()).toMatchObject({ active: true })

    // A revoked connection: its consent is gone.
    const connection = eq(oauthConsents.clientId, client.clientId)
    const consents = await getSystemDb()
      .delete(oauthConsents)
      .where(connection)
      .returning()
    expect(await introspect()).toEqual({ active: false })
    await getSystemDb().insert(oauthConsents).values(consents)
    expect(await introspect()).toMatchObject({ active: true })

    // The organization keeps no member, so the job deletes no organization.
    await getSystemDb().delete(members).where(eq(members.userId, seed.userId))
    await runAdminJob(adminDeleteUser, { userId: seed.userId })
    expect(await introspect()).toEqual({ active: false })
    // Better Auth's user info finds no user and refuses (400).
    for (const transport of userInfoTransports(`Bearer ${sessionless}`))
      expect((await transport()).ok, "user info").toBe(false)
  })
})
