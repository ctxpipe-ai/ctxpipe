import { and, eq, like } from "drizzle-orm"
import { Hono } from "hono"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../test/msw.js"
import type { AppEnv } from "../app/env.js"
import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { accounts, users } from "../db/schema/auth.js"
import { registerAuthRoutes } from "../routes/auth.js"
import { resetBetterAuthForTests } from "./config.js"

// A social sign-in with the email of an existing user: the "email verified"
// value of the provider decides if the new account links to that user.

const base = "http://localhost:3000"
const authPath = `${base}/.auth/api/v1/auth`
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const emailDomain = `social-${suffix}.example.com`

const providers = ["atlassian", "github", "google", "microsoft"] as const
type Provider = (typeof providers)[number]

/** The identity that the msw providers answer with. */
let identity: {
  id: number
  email: string
  verified?: boolean
  /** The `email_verified` claim of the Microsoft token. */
  microsoftEmailVerified?: boolean
} = { id: 0, email: "" }

function googleIdToken() {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000)
  return `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iss: "https://accounts.google.com",
    aud: "google-client",
    sub: String(identity.id),
    email: identity.email,
    email_verified: identity.verified,
    name: "Social Test",
    iat: now,
    exp: now + 3600,
  })}.c2ln`
}

function microsoftIdToken() {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000)
  return `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iss: "https://login.microsoftonline.com/test-tenant/v2.0",
    aud: "microsoft-client",
    tid: "test-tenant",
    sub: String(identity.id),
    oid: String(identity.id),
    email: identity.email,
    email_verified: identity.microsoftEmailVerified,
    verified_primary_email: identity.verified ? [identity.email] : [],
    name: "Social Test",
    iat: now,
    exp: now + 3600,
  })}.c2ln`
}

useMswServer(
  http.post("https://auth.atlassian.com/oauth/token", () =>
    HttpResponse.json({
      access_token: "atlassian-access",
      refresh_token: "atlassian-refresh",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read:me offline_access",
    }),
  ),
  http.get("https://api.atlassian.com/me", () =>
    HttpResponse.json({
      account_id: String(identity.id),
      email: identity.email,
      email_verified: identity.verified,
      name: "Social Test",
      picture: null,
    }),
  ),
  http.post("https://github.com/login/oauth/access_token", () =>
    HttpResponse.json({
      access_token: "gho_test",
      token_type: "bearer",
      scope: "read:user,user:email",
    }),
  ),
  http.get("https://api.github.com/user", () =>
    HttpResponse.json({
      id: identity.id,
      login: `social-${identity.id}`,
      name: "Social Test",
      email: identity.email,
      avatar_url: null,
    }),
  ),
  http.get("https://api.github.com/user/emails", () =>
    HttpResponse.json([
      { email: identity.email, primary: true, verified: identity.verified },
    ]),
  ),
  http.post("https://oauth2.googleapis.com/token", () =>
    HttpResponse.json({
      access_token: "ya29.test",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: googleIdToken(),
    }),
  ),
  http.post("https://login.microsoftonline.com/common/oauth2/v2.0/token", () =>
    HttpResponse.json({
      access_token: "ms.test",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: microsoftIdToken(),
    }),
  ),
  http.get(
    "https://graph.microsoft.com/v1.0/me/photos/*",
    () => new HttpResponse(null, { status: 404 }),
  ),
)

const app = new Hono<AppEnv>()

/** The cookies that a browser keeps: an empty value is a cleared cookie. */
function cookiePairs(response: Response): string[] {
  return response.headers
    .getSetCookie()
    .map((part) => part.split(";")[0] ?? "")
    .filter((pair) => !pair.endsWith("="))
}

/** Starts at `path`, then returns from the provider to the callback. */
async function roundTrip(path: string, provider: Provider, cookie = "") {
  const started = await app.request(`${authPath}/${path}`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json", cookie },
    body: JSON.stringify({ provider, callbackURL: `${base}/done` }),
  })
  expect(started.status).toBe(200)
  const { url } = (await started.json()) as { url: string }
  const state = new URL(url).searchParams.get("state") ?? ""
  return app.request(
    `${authPath}/callback/${provider}?${new URLSearchParams({ code: "test-code", state })}`,
    { headers: { cookie: [cookie, ...cookiePairs(started)].join("; ") } },
  )
}

async function sessionUserId(response: Response) {
  const res = await app.request(`${authPath}/get-session`, {
    headers: { cookie: cookiePairs(response).join("; ") },
  })
  const session = (await res.json()) as { user: { id: string } } | null
  return session?.user.id
}

let count = 0
/** Adds a user, and gives the providers a new, unverified identity with the same email. */
async function seedUserAndIdentity() {
  count++
  const id = `user_social_${suffix}_${count}`
  const email = `user-${count}@${emailDomain}`
  await getSystemDb()
    .insert(users)
    .values({ id, email, name: "Existing user", emailVerified: true })
  identity = { id: Date.now() * 100 + count, email, verified: false }
  return id
}

function linkedAccounts(userId: string, provider: Provider) {
  return getSystemDb()
    .select({
      accountId: accounts.accountId,
      accessToken: accounts.accessToken,
    })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, provider)))
}

describe("a social sign-in with the email of an existing user (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("AUTH_SECRET", "social-sign-in-test-secret-of-32-chars-min")
    vi.stubEnv("GITHUB_WEB_URL", "")
    vi.stubEnv("GITHUB_REDIRECT_URI", "")
    for (const provider of providers) {
      const name = provider.toUpperCase()
      vi.stubEnv(`${name}_CLIENT_ID`, `${provider}-client`)
      vi.stubEnv(`${name}_CLIENT_SECRET`, `${provider}-secret`)
    }
    resetBetterAuthForTests()
    initDb(process.env.DATABASE_URL)
    registerAuthRoutes(app)
  })

  afterAll(async () => {
    await getSystemDb()
      .delete(users)
      .where(like(users.email, `%@${emailDomain}`))
    await closeDb()
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
  })

  it.each(providers)(
    "%s: an email that is not verified gets no session and no link",
    async (provider) => {
      const userId = await seedUserAndIdentity()

      const res = await roundTrip("sign-in/social", provider)

      expect(res.headers.get("location")).toContain("error=account_not_linked")
      expect(await sessionUserId(res)).toBeUndefined()
      expect(await linkedAccounts(userId, provider)).toEqual([])
    },
  )

  it("atlassian: a profile without email_verified gets no session", async () => {
    await seedUserAndIdentity()
    identity.verified = undefined

    const res = await roundTrip("sign-in/social", "atlassian")

    expect(res.headers.get("location")).toContain("error=account_not_linked")
    expect(await sessionUserId(res)).toBeUndefined()
  })

  it("microsoft: the claim email_verified alone gets no session", async () => {
    await seedUserAndIdentity()
    identity.microsoftEmailVerified = true

    const res = await roundTrip("sign-in/social", "microsoft")

    expect(res.headers.get("location")).toContain("error=account_not_linked")
    expect(await sessionUserId(res)).toBeUndefined()
  })

  it.each(providers)(
    "%s: a verified email links, signs in as the user, and stores an encrypted token",
    async (provider) => {
      const userId = await seedUserAndIdentity()
      identity.verified = true

      const res = await roundTrip("sign-in/social", provider)

      expect(res.headers.get("location")).toBe(`${base}/done`)
      expect(await sessionUserId(res)).toBe(userId)
      expect(await linkedAccounts(userId, provider)).toEqual([
        {
          accountId: String(identity.id),
          accessToken: expect.stringMatching(/^[0-9a-f]+$/),
        },
      ])
    },
  )

  it.each(providers)(
    "%s: an account that is already linked signs in without a verified email",
    async (provider) => {
      const userId = await seedUserAndIdentity()
      await getSystemDb()
        .insert(accounts)
        .values({
          id: `acc_social_${suffix}_${count}`,
          accountId: String(identity.id),
          providerId: provider,
          userId,
        })

      const res = await roundTrip("sign-in/social", provider)

      expect(res.headers.get("location")).toBe(`${base}/done`)
      expect(await sessionUserId(res)).toBe(userId)
    },
  )

  it.each(["atlassian", "microsoft"] as const)(
    "%s: a signed-in user links an account whose email is not verified",
    async (provider) => {
      const userId = await seedUserAndIdentity()
      identity.verified = true
      const signedIn = await roundTrip("sign-in/social", "github")
      expect(await sessionUserId(signedIn)).toBe(userId)
      identity.verified = undefined

      const res = await roundTrip(
        "link-social",
        provider,
        cookiePairs(signedIn).join("; "),
      )

      expect(res.headers.get("location")).toBe(`${base}/done`)
      expect(await linkedAccounts(userId, provider)).toMatchObject([
        { accountId: String(identity.id) },
      ])
    },
  )
})
