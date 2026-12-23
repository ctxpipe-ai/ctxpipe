import { generateKeyPairSync, randomUUID } from "node:crypto"

import { eq, inArray, like, sql } from "drizzle-orm"
import { Hono } from "hono"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { signInviteToken, spkiBase64 } from "../../test/invite-token.js"
import { useMswServer } from "../../test/msw.js"
import type { AppEnv } from "../app/env.js"
import { parseEnv } from "../config/env.js"
import { closeDb, getSystemDb, initDb } from "../db/client.js"
import {
  invitations,
  members,
  organizations,
  users,
} from "../db/schema/auth.js"
import { crmIntakeOutbox } from "../db/schema/crm_intake_outbox.js"
import { earlyAccessInviteRedemptions } from "../db/schema/early_access_invite_redemptions.js"
import { registerAuthRoutes } from "../routes/auth.js"
import { userOnboardingRoutes } from "../routes/v1/onboarding.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../test/hono-test-logger.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"
import { INVITE_COOKIE, revokeInvite } from "./early-access.js"
import { withCookieAuth } from "./withAuth.js"

// The early-access gate (CTX-1989) through Better Auth's real endpoints, on
// hosted production with the CRM intake set: each way to sign up, each gate
// path, the outbox rows, and the organization limit.

const base = "http://localhost:3000"
const authPath = `${base}/.auth/api/v1/auth`
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const emailDomain = `gate-${suffix}.example.com`
const inviteIds: string[] = []

// Each run makes its own key pair: no private key is in the repo.
const crm = generateKeyPairSync("ed25519")
const publicKey = spkiBase64(crm.publicKey)

function inviteToken(exp = Date.now() / 1000 + 30 * 86_400) {
  const id = randomUUID()
  inviteIds.push(id)
  return {
    id,
    token: signInviteToken(JSON.stringify({ id, exp }), crm.privateKey),
  }
}

let emailCount = 0
function newEmail(label: string) {
  emailCount++
  return `${label}-${emailCount}@${emailDomain}`
}

/** The OAuth identity that the msw providers answer with. */
let oauthEmail = ""
let oauthVerified = true
/** The `hd` claim of the Google ID token: the Workspace domain, if any. */
let googleHd: string | undefined
let idTokenSeconds = 3600
let oauthId = 0

/** An ID token as the token endpoint of Google or Microsoft returns it. */
function idToken(claims: object) {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "RS256", typ: "JWT" })}.${part({
    sub: String(oauthId),
    email: oauthEmail,
    email_verified: oauthVerified,
    name: "Gate Test",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + idTokenSeconds,
    ...claims,
  })}.c2ln`
}

/** The addresses of the staff domain that this run used, for the clean-up. */
const staffEmails: string[] = []
function staffEmail(domain: string) {
  const email = `staff-${suffix}-${staffEmails.length}@${domain}`
  staffEmails.push(email.toLowerCase())
  return email
}
useMswServer(
  http.post("https://github.com/login/oauth/access_token", () =>
    HttpResponse.json({
      access_token: "gho_test",
      token_type: "bearer",
      scope: "read:user,user:email",
    }),
  ),
  http.get("https://api.github.com/user", () =>
    HttpResponse.json({
      id: oauthId,
      login: `gate-${oauthId}`,
      name: "Gate Test",
      email: oauthEmail,
      avatar_url: null,
    }),
  ),
  http.get("https://api.github.com/user/emails", () =>
    HttpResponse.json([
      { email: oauthEmail, primary: true, verified: true, visibility: null },
    ]),
  ),
  http.post("https://oauth2.googleapis.com/token", () =>
    HttpResponse.json({
      access_token: "ya29.test",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken({
        iss: "https://accounts.google.com",
        aud: "google-client",
        hd: googleHd,
      }),
    }),
  ),
  http.post("https://login.microsoftonline.com/common/oauth2/v2.0/token", () =>
    HttpResponse.json({
      access_token: "ms.test",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken({
        iss: "https://login.microsoftonline.com/gate-tenant/v2.0",
        aud: "microsoft-client",
        tid: "gate-tenant",
        oid: `gate-${oauthId}`,
      }),
    }),
  ),
  http.get(
    "https://graph.microsoft.com/v1.0/me/photos/*",
    () => new HttpResponse(null, { status: 404 }),
  ),
  // Better Auth dashboard events when a local .env.local enables them.
  http.post(
    "https://dash.better-auth.com/*",
    () => new HttpResponse(null, { status: 204 }),
  ),
)

function cookiePairs(response: Response): string[] {
  return response.headers.getSetCookie().map((part) => part.split(";")[0] ?? "")
}

function inviteCookie(token: string) {
  return `${INVITE_COOKIE}=${token}`
}

function signUpEmail(email: string, cookie = "") {
  return getAuth().handler(
    new Request(`${authPath}/sign-up/email`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({
        name: "Gate Test",
        email,
        password: "gate-test-password-1",
      }),
    }),
  )
}

/** The full OAuth round trip of a provider, with the invite cookie when given. */
async function signUpOAuth(
  provider: "github" | "google" | "microsoft",
  email: string,
  cookie = "",
) {
  oauthEmail = email
  oauthId++
  const started = await getAuth().handler(
    new Request(`${authPath}/sign-in/social`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ provider, callbackURL: `${base}/onboarding` }),
    }),
  )
  expect(started.status).toBe(200)
  const { url } = (await started.json()) as { url: string }
  const state = new URL(url).searchParams.get("state") ?? ""
  const cookies = [...cookiePairs(started), ...(cookie ? [cookie] : [])]
  return getAuth().handler(
    new Request(
      `${authPath}/callback/${provider}?${new URLSearchParams({ code: "test-code", state })}`,
      { headers: { cookie: cookies.join("; ") } },
    ),
  )
}

/** The public auth routes on the stubbed deployment. */
function authRoutes() {
  const app = new Hono<AppEnv>()
  app.use("*", async (c, next) => {
    c.set("env", parseEnv(process.env))
    await next()
  })
  registerAuthRoutes(app)
  return app
}

/** The invite page's check. */
function checkInvite(token: string) {
  return authRoutes().request("/.auth/api/v1/public/early-access-invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  })
}

async function userByEmail(email: string) {
  const [user] = await getSystemDb()
    .select()
    .from(users)
    .where(eq(users.email, email))
  return user
}

async function outboxRows(email: string) {
  const rows = await getSystemDb().select().from(crmIntakeOutbox)
  return rows.filter((row) => row.payload?.email === email)
}

async function expectRefused(response: Response, email: string) {
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({
    code: "EARLY_ACCESS_REQUIRED",
  })
  expect(await userByEmail(email)).toBeUndefined()
}

/** An OAuth refusal sends the browser to the waitlist page and makes no user. */
async function expectOAuthRefused(response: Response, email: string) {
  expect(response.headers.get("location")).toBe(`${base}/.auth/early-access`)
  expect(await userByEmail(email.toLowerCase())).toBeUndefined()
}

async function seedInvitation(email: string, expiresAt: Date) {
  const inviter = `user_gate_${suffix}_${emailCount}`
  const orgId = `org_gate_${suffix}_${emailCount}`
  await getSystemDb()
    .insert(users)
    .values({ id: inviter, email: newEmail("inviter"), name: "Inviter" })
  await getSystemDb()
    .insert(organizations)
    .values({
      id: orgId,
      name: "Gate Org",
      slug: `gate-${suffix}-${emailCount}`,
      createdAt: new Date(),
    })
  await getSystemDb()
    .insert(invitations)
    .values({
      id: `inv_gate_${suffix}_${emailCount}`,
      organizationId: orgId,
      email,
      role: "member",
      status: "pending",
      expiresAt,
      inviterId: inviter,
    })
  return orgId
}

function stubDeployment(keys: string | undefined) {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
  vi.stubEnv("CRM_INTAKE_URL", "https://crm.example.test/intake/v1/contacts")
  vi.stubEnv("AUTH_BASE_URL", base)
  vi.stubEnv("AUTH_SECRET", "early-access-test-secret-of-32-chars-at-least")
  // No email transport: a sign-up needs no verification.
  vi.stubEnv("EMAIL_FROM_ADDRESS", "")
  vi.stubEnv("GITHUB_CLIENT_ID", "github-client")
  vi.stubEnv("GITHUB_CLIENT_SECRET", "github-client-secret")
  vi.stubEnv("GITHUB_WEB_URL", "")
  vi.stubEnv("GITHUB_REDIRECT_URI", "")
  vi.stubEnv("GOOGLE_CLIENT_ID", "google-client")
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "google-client-secret")
  vi.stubEnv("MICROSOFT_CLIENT_ID", "microsoft-client")
  vi.stubEnv("MICROSOFT_CLIENT_SECRET", "microsoft-client-secret")
  vi.stubEnv("EARLY_ACCESS_INVITE_PUBLIC_KEYS", keys ?? "")
  resetBetterAuthForTests()
}

describe("the early-access gate (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initDb(process.env.DATABASE_URL)
  })

  beforeEach(() => {
    oauthVerified = true
    googleHd = undefined
    idTokenSeconds = 3600
    stubDeployment(publicKey)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
  })

  afterAll(async () => {
    try {
      await getSystemDb()
        .delete(organizations)
        .where(like(organizations.slug, `gate-${suffix}%`))
      await getSystemDb()
        .delete(users)
        .where(like(users.email, `%@${emailDomain}`))
      await getSystemDb().delete(users).where(inArray(users.email, staffEmails))
      // The sign-up rows go with their users.
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(
          sql`${crmIntakeOutbox.payload}->>'email' like ${`%@${emailDomain}`}`,
        )
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(
          inArray(
            sql<string>`${crmIntakeOutbox.payload}->>'email'`,
            staffEmails,
          ),
        )
      if (inviteIds.length > 0)
        await getSystemDb()
          .delete(earlyAccessInviteRedemptions)
          .where(inArray(earlyAccessInviteRedemptions.inviteId, inviteIds))
    } finally {
      await closeDb()
    }
  })

  describe("an email sign-up", () => {
    it("with a valid invite makes the account, uses the invite, and its sign-up row names the invite", async () => {
      const { id, token } = inviteToken()
      const email = newEmail("invited")
      const response = await signUpEmail(email, inviteCookie(token))
      expect(response.status).toBe(200)

      const user = await userByEmail(email)
      const [redemption] = await getSystemDb()
        .select()
        .from(earlyAccessInviteRedemptions)
        .where(eq(earlyAccessInviteRedemptions.inviteId, id))
      expect(redemption?.userId).toBe(user?.id)
      const [row] = await outboxRows(email)
      expect(row).toMatchObject({
        source: "app-signup",
        userId: user?.id,
        payload: { email, externalId: user?.id, inviteId: id },
      })
    })

    it("refuses a second account with the same invite, also with another email", async () => {
      const { token } = inviteToken()
      expect(
        (await signUpEmail(newEmail("first"), inviteCookie(token))).status,
      ).toBe(200)
      const second = newEmail("second")
      await expectRefused(
        await signUpEmail(second, inviteCookie(token)),
        second,
      )
    })

    it("refuses an expired invite", async () => {
      const { token } = inviteToken(Date.now() / 1000 - 60)
      const email = newEmail("expired")
      await expectRefused(await signUpEmail(email, inviteCookie(token)), email)
    })

    it("refuses a changed invite", async () => {
      const { token } = inviteToken()
      const [version, payload = "", signature] = token.split(".")
      const claims = JSON.parse(
        Buffer.from(payload, "base64url").toString(),
      ) as { id: string; exp: number }
      const changed = Buffer.from(
        JSON.stringify({ ...claims, id: randomUUID() }),
      ).toString("base64url")
      const email = newEmail("tampered")
      await expectRefused(
        await signUpEmail(
          email,
          inviteCookie(`${version}.${changed}.${signature}`),
        ),
        email,
      )
    })

    it("with no invite is refused and goes to the CRM waitlist once", async () => {
      const email = newEmail("waitlist")
      await expectRefused(await signUpEmail(email), email)
      await expectRefused(await signUpEmail(email), email)

      const rows = await outboxRows(email)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        source: "app-waitlist",
        userId: null,
        sentAt: null,
      })
      // The name is free text of a stranger: it does not go to the CRM.
      expect(rows[0]?.payload).toEqual({
        email,
        occurredAt: expect.any(String),
      })
      expect(rows[0]?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now())
    })

    it("with a value that is not an email address is refused, and does not go to the waitlist", async () => {
      const email = `not an address ${suffix}`
      const response = await signUpEmail(email)
      expect(response.status).toBe(400)
      expect(await outboxRows(email)).toEqual([])
    })

    it("with the address of an account and no invite is refused alike, and does not go to the waitlist", async () => {
      const { token } = inviteToken()
      const email = newEmail("existing")
      expect((await signUpEmail(email, inviteCookie(token))).status).toBe(200)

      const again = await signUpEmail(email)
      expect(again.status).toBe(403)
      expect(await again.json()).toMatchObject({
        code: "EARLY_ACCESS_REQUIRED",
      })
      expect(
        (await outboxRows(email)).filter((r) => r.source === "app-waitlist"),
      ).toEqual([])
    })

    it("with a pending organization invitation for the email makes the account, without an invite", async () => {
      const email = newEmail("org-invited")
      await seedInvitation(email, new Date(Date.now() + 86_400_000))
      expect((await signUpEmail(email)).status).toBe(200)
      expect(await userByEmail(email)).toBeDefined()
    })

    it("with an expired organization invitation is refused", async () => {
      const email = newEmail("org-expired")
      await seedInvitation(email, new Date(Date.now() - 1000))
      await expectRefused(await signUpEmail(email), email)
    })
  })

  describe.each(["github", "google"] as const)("a %s sign-up", (provider) => {
    it("with a valid invite makes the account and uses the invite", async () => {
      const { id, token } = inviteToken()
      const email = newEmail(`${provider}-invited`)
      const response = await signUpOAuth(provider, email, inviteCookie(token))
      expect(response.status).toBe(302)
      expect(response.headers.get("location")).toBe(`${base}/onboarding`)

      const user = await userByEmail(email)
      const [redemption] = await getSystemDb()
        .select()
        .from(earlyAccessInviteRedemptions)
        .where(eq(earlyAccessInviteRedemptions.inviteId, id))
      expect(redemption?.userId).toBe(user?.id)
    })

    it("with a pending organization invitation makes the account", async () => {
      const email = newEmail(`${provider}-org-invited`)
      await seedInvitation(email, new Date(Date.now() + 86_400_000))
      const response = await signUpOAuth(provider, email)
      expect(response.status).toBe(302)
      expect(response.headers.get("location")).toBe(`${base}/onboarding`)
      expect(await userByEmail(email)).toBeDefined()
    })

    it("with no invite sends the browser to the waitlist page, and the person to the CRM waitlist", async () => {
      const email = newEmail(`${provider}-waitlist`)
      const response = await signUpOAuth(provider, email)
      expect(response.status).toBe(302)
      await expectOAuthRefused(response, email)
      const rows = await outboxRows(email)
      expect(rows).toMatchObject([{ source: "app-waitlist" }])
      expect(rows[0]?.payload).toEqual({
        email,
        occurredAt: expect.any(String),
      })
    })

    it("with a used invite is refused", async () => {
      const { token } = inviteToken()
      expect(
        (await signUpEmail(newEmail("first"), inviteCookie(token))).status,
      ).toBe(200)
      const email = newEmail(`${provider}-reused`)
      await expectOAuthRefused(
        await signUpOAuth(provider, email, inviteCookie(token)),
        email,
      )
    })
  })

  describe("a revoked invite", () => {
    it("is refused by email and by each provider, also with a cookie from before the revoke", async () => {
      const { id, token } = inviteToken()
      // The invite page gave this cookie when the invite was usable.
      const page = await checkInvite(token)
      expect(await page.json()).toEqual({ valid: true })
      const [cookie = ""] = cookiePairs(page)
      expect(cookie).toBe(inviteCookie(token))
      await revokeInvite(id)

      const email = newEmail("revoked")
      await expectRefused(await signUpEmail(email, cookie), email)
      for (const provider of ["github", "google", "microsoft"] as const) {
        const oauth = newEmail(`revoked-${provider}`)
        await expectOAuthRefused(
          await signUpOAuth(provider, oauth, cookie),
          oauth,
        )
      }
    })

    it("is not valid on the invite page, and gets no cookie", async () => {
      const { id, token } = inviteToken()
      await revokeInvite(id)
      const response = await checkInvite(token)
      expect(await response.json()).toEqual({ valid: false })
      expect(response.headers.get("set-cookie")).toBeNull()
    })

    it("leaves each other invite usable", async () => {
      await revokeInvite(inviteToken().id)
      await revokeInvite(inviteToken().id)
      const { token } = inviteToken()
      expect(await (await checkInvite(token)).json()).toEqual({ valid: true })
      expect(
        (await signUpEmail(newEmail("other"), inviteCookie(token))).status,
      ).toBe(200)
    })

    it("at the same time as a sign-up: one of the two wins", async () => {
      const { id, token } = inviteToken()
      const email = newEmail("revoke-race")
      const [signUp, revoked] = await Promise.all([
        signUpEmail(email, inviteCookie(token)),
        revokeInvite(id),
      ])
      expect(signUp.status).toBe(revoked ? 403 : 200)
    })
  })

  describe("a staff address", () => {
    it("of the team's Google Workspace makes the account, and uses no invite and no waitlist", async () => {
      googleHd = "ctxpipe.ai"
      const { id, token } = inviteToken()
      const email = staffEmail("ctxpipe.ai")
      const response = await signUpOAuth("google", email, inviteCookie(token))
      expect(response.status).toBe(302)
      expect(response.headers.get("location")).toBe(`${base}/onboarding`)
      expect((await userByEmail(email))?.emailVerified).toBe(true)

      // The invite in the cookie is not used: it still makes an account.
      expect(
        await getSystemDb()
          .select()
          .from(earlyAccessInviteRedemptions)
          .where(eq(earlyAccessInviteRedemptions.inviteId, id)),
      ).toEqual([])
      expect(
        (await signUpEmail(newEmail("after-staff"), inviteCookie(token)))
          .status,
      ).toBe(200)
      expect(
        (await outboxRows(email)).filter((r) => r.source === "app-waitlist"),
      ).toEqual([])
    })

    it("in capitals makes the account", async () => {
      googleHd = "ctxpipe.ai"
      const email = staffEmail("CTXPIPE.AI")
      const response = await signUpOAuth("google", email)
      expect(response.headers.get("location")).toBe(`${base}/onboarding`)
      expect(await userByEmail(email.toLowerCase())).toBeDefined()
    })

    it.each([
      ["no Workspace (a personal Google account)", undefined],
      ["another Workspace", "example.com"],
    ])("of a Google account of %s is refused", async (_, hd) => {
      googleHd = hd
      const email = staffEmail("ctxpipe.ai")
      await expectOAuthRefused(await signUpOAuth("google", email), email)
    })

    it("that Google did not verify is refused", async () => {
      googleHd = "ctxpipe.ai"
      oauthVerified = false
      const email = staffEmail("ctxpipe.ai")
      await expectOAuthRefused(await signUpOAuth("google", email), email)
    })

    it("that GitHub verified is refused", async () => {
      const email = staffEmail("ctxpipe.ai")
      await expectOAuthRefused(await signUpOAuth("github", email), email)
    })

    it("that a Microsoft tenant calls verified is refused", async () => {
      const email = staffEmail("ctxpipe.ai")
      await expectOAuthRefused(await signUpOAuth("microsoft", email), email)
    })

    it("in an email sign-up is refused", async () => {
      const email = staffEmail("ctxpipe.ai")
      await expectRefused(await signUpEmail(email), email)
    })

    it.each(["ctxpipe.ai.evil.com", "notctxpipe.ai", "sub.ctxpipe.ai"])(
      "of the look-alike domain %s is refused, also in the team's Workspace",
      async (domain) => {
        googleHd = "ctxpipe.ai"
        const email = staffEmail(domain)
        await expectOAuthRefused(await signUpOAuth("google", email), email)
      },
    )
  })

  it("an existing user signs in with OAuth without an invite", async () => {
    const email = newEmail("returning")
    const { token } = inviteToken()
    expect(
      (await signUpOAuth("github", email, inviteCookie(token))).status,
    ).toBe(302)
    oauthId-- // the same GitHub account again
    const again = await signUpOAuth("github", email)
    expect(again.headers.get("location")).toBe(`${base}/onboarding`)
  })

  it("two sign-ups with one invite at the same time make one account", async () => {
    const { token } = inviteToken()
    const emails = [newEmail("race-a"), newEmail("race-b")]
    const responses = await Promise.all(
      emails.map((email) => signUpEmail(email, inviteCookie(token))),
    )
    expect(responses.map((r) => r.status).sort()).toEqual([200, 403])
  })

  describe("without EARLY_ACCESS_INVITE_PUBLIC_KEYS", () => {
    it("makes each account as before", async () => {
      stubDeployment(undefined)
      const email = newEmail("open")
      expect((await signUpEmail(email)).status).toBe(200)
      expect((await signUpOAuth("github", newEmail("open-gh"))).status).toBe(
        302,
      )
      expect(await userByEmail(email)).toBeDefined()
    })
  })

  describe("organizations", () => {
    async function signedInUser() {
      const { token } = inviteToken()
      const response = await signUpEmail(newEmail("owner"), inviteCookie(token))
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as { user: { id: string } }
      return { userId: user.id, cookie: cookiePairs(response).join("; ") }
    }

    function createOrganization(cookie: string, slug: string) {
      return getAuth().handler(
        new Request(`${authPath}/organization/create`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json", cookie },
          body: JSON.stringify({ name: "Gate Org", slug }),
        }),
      )
    }

    it("lets each user create one organization", async () => {
      const { cookie } = await signedInUser()
      expect(await canCreateOrganization(cookie)).toBe(true)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-one`)).status,
      ).toBe(200)
      const second = await createOrganization(cookie, `gate-${suffix}-two`)
      expect(second.status).toBe(403)
      expect(await second.json()).toMatchObject({
        message:
          "While we're in early access, each account can create one organization. Contact us if you need another.",
      })
    })

    it("does not count an organization that the user joined", async () => {
      const { userId, cookie } = await signedInUser()
      const joined = `org_gate_${suffix}_joined`
      await getSystemDb()
        .insert(organizations)
        .values({
          id: joined,
          name: "Joined",
          slug: `gate-${suffix}-joined`,
          createdAt: new Date(),
        })
      await getSystemDb()
        .insert(members)
        .values({
          id: `mbr_gate_${suffix}_joined`,
          organizationId: joined,
          userId,
          role: "member",
          createdAt: new Date(),
        })
      expect(
        (await createOrganization(cookie, `gate-${suffix}-own`)).status,
      ).toBe(200)
    })

    /** If the onboarding page offers the form to create an organization. */
    async function canCreateOrganization(cookie: string) {
      const app = new Hono<AppEnv>()
      app.use("*", contextStorage(), withTestRequestLogger)
      app.use("*", async (c, next) => {
        c.set("env", parseEnv(process.env))
        await next()
      })
      app.use("*", withCookieAuth)
      app.route("/api/v1/onboarding", userOnboardingRoutes)
      const response = await app.request("/api/v1/onboarding/user", {
        headers: { cookie },
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as { canCreateOrganization: boolean }
      return body.canCreateOrganization
    }

    it.each([
      ["email", signUpEmail],
      ["Google", (email: string) => signUpOAuth("google", email)],
    ])(
      "refuses a user who came through an organization invitation and signed up with %s",
      async (provider, signUp) => {
        // A Workspace of another company.
        googleHd = emailDomain
        const email = newEmail("org-invited-owner")
        await seedInvitation(email, new Date(Date.now() + 86_400_000))
        const cookie = cookiePairs(await signUp(email)).join("; ")
        const response = await createOrganization(
          cookie,
          `gate-${suffix}-invited-${provider.toLowerCase()}`,
        )
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({
          message:
            "While we're in early access, your account can join organizations but not create one. Contact us if you need your own.",
        })
        expect(await canCreateOrganization(cookie)).toBe(false)
      },
    )

    it("lets a user with an account from before the gate create one", async () => {
      const email = newEmail("before-gate")
      await seedInvitation(email, new Date(Date.now() + 86_400_000))
      const cookie = cookiePairs(await signUpEmail(email)).join("; ")
      await getSystemDb()
        .update(users)
        .set({ createdAt: new Date("2026-12-01T00:00:00Z") })
        .where(eq(users.email, email))
      expect(await canCreateOrganization(cookie)).toBe(true)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-before`)).status,
      ).toBe(200)
    })

    it("lets a staff account of the team's Google Workspace create one", async () => {
      googleHd = "ctxpipe.ai"
      const response = await signUpOAuth("google", staffEmail("ctxpipe.ai"))
      const cookie = cookiePairs(response).join("; ")
      expect(await canCreateOrganization(cookie)).toBe(true)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-staff`)).status,
      ).toBe(200)
    })

    it("refuses a staff account when its Google sign-in expired, until the next one", async () => {
      googleHd = "ctxpipe.ai"
      const email = staffEmail("ctxpipe.ai")
      await signUpOAuth("google", email)
      const signInAgain = async () => {
        oauthId-- // the same Google account again
        return cookiePairs(await signUpOAuth("google", email)).join("; ")
      }
      idTokenSeconds = -60
      expect(await canCreateOrganization(await signInAgain())).toBe(false)
      idTokenSeconds = 3600
      expect(await canCreateOrganization(await signInAgain())).toBe(true)
    })

    it.each([
      ["with an address that Google did not verify", "ctxpipe.ai", false],
      ["with an address of another domain", emailDomain, true],
    ])(
      "refuses an invited Google account of the team's Workspace %s",
      async (_, domain, verified) => {
        googleHd = "ctxpipe.ai"
        oauthVerified = verified
        const email = staffEmail(domain)
        await seedInvitation(email, new Date(Date.now() + 86_400_000))
        const cookie = cookiePairs(await signUpOAuth("google", email)).join(
          "; ",
        )
        expect(await canCreateOrganization(cookie)).toBe(false)
      },
    )

    it("has no limit without the gate", async () => {
      stubDeployment(undefined)
      const email = newEmail("open-owner")
      const response = await signUpEmail(email)
      const cookie = cookiePairs(response).join("; ")
      expect(await canCreateOrganization(cookie)).toBe(true)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-open-1`)).status,
      ).toBe(200)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-open-2`)).status,
      ).toBe(200)
    })
  })

  it.each([
    ["on, so that the sign-up links to our policies", publicKey, true],
    ["off, so that a self-hosted sign-up does not", undefined, false],
  ])("the public auth config says that the gate is %s", async (_, keys, on) => {
    stubDeployment(keys)
    const response = await authRoutes().request("/.auth/api/config")
    expect(await response.json()).toMatchObject({ earlyAccess: on })
  })

  describe("the invite page's check", () => {
    it("keeps a usable token in an HttpOnly cookie for Better Auth's endpoints", async () => {
      const { token } = inviteToken()
      const response = await checkInvite(token)
      expect(await response.json()).toEqual({ valid: true })
      const cookie = response.headers.get("set-cookie") ?? ""
      expect(cookie).toContain(`${INVITE_COOKIE}=${token}`)
      expect(cookie).toContain("Path=/.auth/api/v1/auth")
      expect(cookie).toContain("HttpOnly")
      expect(cookie).toContain("SameSite=Lax")
      expect(cookie).toContain("Max-Age=3600")
    })

    it.each([
      ["expired", () => inviteToken(Date.now() / 1000 - 60).token],
      ["invalid", () => `${inviteToken().token}x`],
    ])("says an %s token is not valid, and sets no cookie", async (_, make) => {
      const response = await checkInvite(make())
      expect(await response.json()).toEqual({ valid: false })
      expect(response.headers.get("set-cookie")).toBeNull()
    })

    it("says a used token is not valid", async () => {
      const { token } = inviteToken()
      expect(
        (await signUpEmail(newEmail("used"), inviteCookie(token))).status,
      ).toBe(200)
      expect(await (await checkInvite(token)).json()).toEqual({ valid: false })
    })

    it("says no token is valid without the gate", async () => {
      stubDeployment(undefined)
      expect(await (await checkInvite(inviteToken().token)).json()).toEqual({
        valid: false,
      })
    })
  })
})
