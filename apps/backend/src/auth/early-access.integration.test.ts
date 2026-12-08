import { generateKeyPairSync, randomUUID, sign } from "node:crypto"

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
import { getAuth, resetBetterAuthForTests } from "./config.js"
import { INVITE_COOKIE } from "./early-access.js"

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
const publicKey = crm.publicKey
  .export({ format: "der", type: "spki" })
  .toString("base64")

function inviteToken(exp = Date.now() / 1000 + 30 * 86_400) {
  const id = randomUUID()
  inviteIds.push(id)
  const payload = Buffer.from(JSON.stringify({ id, exp })).toString("base64url")
  const signature = sign(
    null,
    Buffer.from(`v1.${payload}`, "ascii"),
    crm.privateKey,
  )
  return { id, token: `v1.${payload}.${signature.toString("base64url")}` }
}

let emailCount = 0
function newEmail(label: string) {
  emailCount++
  return `${label}-${emailCount}@${emailDomain}`
}

/** The OAuth identity that the msw providers answer with. */
let oauthEmail = ""
let oauthId = 0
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
  http.post("https://oauth2.googleapis.com/token", () => {
    const part = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url")
    const idToken = `${part({ alg: "RS256", typ: "JWT" })}.${part({
      iss: "https://accounts.google.com",
      aud: "google-client",
      sub: String(oauthId),
      email: oauthEmail,
      email_verified: true,
      name: "Gate Test",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.c2ln`
    return HttpResponse.json({
      access_token: "ya29.test",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken,
    })
  }),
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
  provider: "github" | "google",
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
  vi.stubEnv("EARLY_ACCESS_INVITE_PUBLIC_KEYS", keys ?? "")
  resetBetterAuthForTests()
}

describe("the early-access gate (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initDb(process.env.DATABASE_URL)
  })

  beforeEach(() => stubDeployment(publicKey))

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
      // The sign-up rows go with their users.
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(
          sql`${crmIntakeOutbox.payload}->>'email' like ${`%@${emailDomain}`}`,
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
        payload: { email, name: "Gate Test" },
      })
      expect(rows[0]?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now())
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
      expect(response.headers.get("location")).toBe(
        `${base}/.auth/early-access`,
      )
      expect(await userByEmail(email)).toBeUndefined()
      expect(await outboxRows(email)).toMatchObject([
        { source: "app-waitlist", payload: { email } },
      ])
    })

    it("with a used invite is refused", async () => {
      const { token } = inviteToken()
      expect(
        (await signUpEmail(newEmail("first"), inviteCookie(token))).status,
      ).toBe(200)
      const email = newEmail(`${provider}-reused`)
      const response = await signUpOAuth(provider, email, inviteCookie(token))
      expect(response.headers.get("location")).toBe(
        `${base}/.auth/early-access`,
      )
      expect(await userByEmail(email)).toBeUndefined()
    })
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

    it("has no limit without the gate", async () => {
      stubDeployment(undefined)
      const email = newEmail("open-owner")
      const response = await signUpEmail(email)
      const cookie = cookiePairs(response).join("; ")
      expect(
        (await createOrganization(cookie, `gate-${suffix}-open-1`)).status,
      ).toBe(200)
      expect(
        (await createOrganization(cookie, `gate-${suffix}-open-2`)).status,
      ).toBe(200)
    })
  })

  describe("the invite page's check", () => {
    function check(token: string) {
      const app = new Hono<AppEnv>()
      app.use("*", async (c, next) => {
        c.set("env", parseEnv(process.env))
        await next()
      })
      registerAuthRoutes(app)
      return app.request("/.auth/api/v1/public/early-access-invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      })
    }

    it("keeps a usable token in an HttpOnly cookie for Better Auth's endpoints", async () => {
      const { token } = inviteToken()
      const response = await check(token)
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
      const response = await check(make())
      expect(await response.json()).toEqual({ valid: false })
      expect(response.headers.get("set-cookie")).toBeNull()
    })

    it("says a used token is not valid", async () => {
      const { token } = inviteToken()
      expect(
        (await signUpEmail(newEmail("used"), inviteCookie(token))).status,
      ).toBe(200)
      expect(await (await check(token)).json()).toEqual({ valid: false })
    })

    it("says no token is valid without the gate", async () => {
      stubDeployment(undefined)
      expect(await (await check(inviteToken().token)).json()).toEqual({
        valid: false,
      })
    })
  })
})
