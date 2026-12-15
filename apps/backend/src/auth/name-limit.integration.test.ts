import { eq, inArray } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { useMswServer } from "../../test/msw.js"
import { getSystemDb } from "../db/client.js"
import { organizations, users } from "../db/schema/auth.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"

// The length limit of organization and user names (CTX-2159) through Better
// Auth's real endpoints. An emoji is one character.

const base = "http://localhost:3000"
const authPath = `${base}/.auth/api/v1/auth`
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const longest = "🦊".repeat(100)
const tooLong = `${longest}x`
const githubEmail = `name-github-${suffix}@example.com`
const signUpEmail = `name-sign-up-${suffix}@example.com`
let owner: SeededOrg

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
      id: Date.now(),
      login: `name-${suffix}`,
      name: tooLong,
      email: githubEmail,
      avatar_url: null,
    }),
  ),
  http.get("https://api.github.com/user/emails", () =>
    HttpResponse.json([
      { email: githubEmail, primary: true, verified: true, visibility: null },
    ]),
  ),
)

function post(path: string, body: Record<string, unknown>, cookie = "") {
  return getAuth().handler(
    new Request(`${authPath}${path}`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  )
}

async function expectRefused(response: Response, kind: string) {
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    message: `The ${kind} name must be text of at most 100 characters.`,
  })
}

async function userName(email: string) {
  const [user] = await getSystemDb()
    .select({ name: users.name })
    .from(users)
    .where(eq(users.email, email))
  return user?.name
}

describe("the length limit of names (Postgres)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("SMTP_CONNECTION_URL", "")
    vi.stubEnv("GITHUB_CLIENT_ID", "github-client")
    vi.stubEnv("GITHUB_CLIENT_SECRET", "github-secret")
    resetBetterAuthForTests()
    owner = await seedOrg()
  })

  afterAll(async () => {
    await getSystemDb()
      .delete(organizations)
      .where(eq(organizations.slug, `name-${suffix}`))
    await getSystemDb()
      .delete(users)
      .where(inArray(users.email, [githubEmail, signUpEmail]))
    if (owner) await cleanupSeededOrg(owner)
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
  })

  it("refuses a long organization name on create and on update", async () => {
    const create = (name: string) =>
      post(
        "/organization/create",
        { name, slug: `name-${suffix}` },
        owner.cookie,
      )
    await expectRefused(await create(tooLong), "organization")
    expect((await create(longest)).status).toBe(200)

    const update = (data: Record<string, unknown>) =>
      post(
        "/organization/update",
        { organizationId: owner.orgId, data },
        owner.cookie,
      )
    await expectRefused(await update({ name: tooLong }), "organization")
    expect((await update({ name: longest })).status).toBe(200)
  })

  it("refuses a long user name on sign-up, also for an address that has an account", async () => {
    const signUp = (email: string, name: string) =>
      post("/sign-up/email", { name, email, password: "name-limit-password" })
    await expectRefused(await signUp(signUpEmail, tooLong), "user")
    expect(await userName(signUpEmail)).toBeUndefined()
    await expectRefused(await signUp(owner.email, tooLong), "user")
    expect((await signUp(signUpEmail, longest)).status).toBe(200)
  })

  it("refuses a long user name on update, and keeps an older one until its edit", async () => {
    const update = (body: Record<string, unknown>) =>
      post("/update-user", body, owner.cookie)
    await expectRefused(await update({ name: tooLong }), "user")
    await expectRefused(await update({ name: [tooLong] }), "user")
    await expectRefused(await update({ name: { first: tooLong } }), "user")

    await getSystemDb()
      .update(users)
      .set({ name: tooLong })
      .where(eq(users.id, owner.userId))
    expect((await update({ image: "https://example.com/a.png" })).status).toBe(
      200,
    )
    expect(await userName(owner.email)).toBe(tooLong)
    expect((await update({ name: longest })).status).toBe(200)
    expect(await userName(owner.email)).toBe(longest)
  })

  it("refuses a long user name that the server creates outside a sign-in", async () => {
    const { internalAdapter } = await getAuth().$context
    await expect(
      internalAdapter.createUser(
        { name: tooLong, email: signUpEmail, emailVerified: true },
        { method: "admin" },
      ),
    ).rejects.toMatchObject({ status: "BAD_REQUEST" })
  })

  it("shortens a long name from a social provider", async () => {
    const started = await post("/sign-in/social", {
      provider: "github",
      callbackURL: `${base}/onboarding`,
    })
    const { url } = (await started.json()) as { url: string }
    const state = new URL(url).searchParams.get("state") ?? ""
    const callback = await getAuth().handler(
      new Request(
        `${authPath}/callback/github?${new URLSearchParams({ code: "test-code", state })}`,
        {
          headers: {
            cookie: started.headers
              .getSetCookie()
              .map((part) => part.split(";")[0])
              .join("; "),
          },
        },
      ),
    )
    expect(callback.headers.get("location")).toBe(`${base}/onboarding`)
    expect(await userName(githubEmail)).toBe(longest)
  })
})
