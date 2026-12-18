import { eq, like } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { users, verifications } from "../db/schema/auth.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"
import { unverifyChangedDashAddress } from "./dash-address.js"

// The user update hook against the dashboard's address change (CTX-2187),
// with the endpoint contexts that Better Auth gives it.

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const emailDomain = `dash-${suffix}.example.com`
const userId = `user_dash_${suffix}`
const email = `person@${emailDomain}`

/** The context of `/dash/update-user`, whose verified token names the target user. */
function dashUpdate(payload?: { userId?: string }) {
  return { path: "/dash/update-user", context: { payload } }
}

describe("the address change of the Better Auth dashboard (Postgres)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initDb(process.env.DATABASE_URL)
    await getSystemDb()
      .insert(users)
      .values({ id: userId, name: "Ada Dash", email, emailVerified: true })
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
    try {
      await getSystemDb()
        .delete(verifications)
        .where(like(verifications.identifier, `reset-password:dash-${suffix}%`))
      await getSystemDb()
        .delete(users)
        .where(like(users.email, `%@${emailDomain}`))
    } finally {
      await closeDb()
    }
  })

  it("takes the verification away from a new address, also when the form says it is verified", async () => {
    const changed = `moved@${emailDomain}`
    expect(
      await unverifyChangedDashAddress(
        { email: changed },
        dashUpdate({ userId }),
      ),
    ).toEqual({ data: { emailVerified: false } })
    expect(
      await unverifyChangedDashAddress(
        { email: changed, emailVerified: true },
        dashUpdate({ userId }),
      ),
    ).toEqual({ data: { emailVerified: false } })
  })

  it("ends the open reset links of the user, so that an old link neither sets a password nor verifies the new address", async () => {
    const base = "http://localhost:3000"
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("AUTH_SECRET", "dash-address-test-secret-of-32-chars-min")
    resetBetterAuthForTests()
    const resetLink = async (owner: string, n: number) => {
      const token = `dash-${suffix}-${n}`
      await getSystemDb()
        .insert(verifications)
        .values({
          id: `ver_dash_${suffix}_${n}`,
          identifier: `reset-password:${token}`,
          value: owner,
          expiresAt: new Date(Date.now() + 3_600_000),
        })
      return token
    }
    const other = `${userId}_other`
    await getSystemDb()
      .insert(users)
      .values({ id: other, name: "Bo Dash", email: `bo@${emailDomain}` })
    const oldLink = await resetLink(userId, 1)
    const unchangedLink = await resetLink(userId, 2)
    const othersLink = await resetLink(other, 3)

    // The unchanged address keeps the links.
    await unverifyChangedDashAddress({ email }, dashUpdate({ userId }))
    expect(
      await getSystemDb().$count(
        verifications,
        eq(verifications.value, userId),
      ),
    ).toBe(2)

    await unverifyChangedDashAddress(
      { email: `moved-again@${emailDomain}` },
      dashUpdate({ userId }),
    )
    await getSystemDb()
      .update(users)
      .set({ emailVerified: false })
      .where(eq(users.id, userId))
    for (const token of [oldLink, unchangedLink]) {
      const response = await getAuth().handler(
        new Request(`${base}/.auth/api/v1/auth/reset-password`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json" },
          body: JSON.stringify({
            newPassword: "dash-address-password-1",
            token,
          }),
        }),
      )
      expect(response.status).toBe(400)
    }
    const [target] = await getSystemDb()
      .select({ emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.id, userId))
    expect(target?.emailVerified).toBe(false)
    // The links of another user stay.
    expect(
      await getSystemDb().$count(
        verifications,
        eq(verifications.identifier, `reset-password:${othersLink}`),
      ),
    ).toBe(1)
    await getSystemDb()
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.id, userId))
  })

  it("keeps an explicit verification of the address that the user has", async () => {
    expect(
      await unverifyChangedDashAddress(
        { email, emailVerified: true },
        dashUpdate({ userId }),
      ),
    ).toBeUndefined()
  })

  it.each([
    ["no token payload", dashUpdate()],
    ["no target in the payload", dashUpdate({})],
    ["a target that no user is", dashUpdate({ userId: `${userId}_missing` })],
  ])(
    "takes the verification away when the address is written with %s",
    async (_, context) => {
      expect(
        await unverifyChangedDashAddress(
          { email, emailVerified: true },
          context,
        ),
      ).toEqual({ data: { emailVerified: false } })
    },
  )

  it.each([
    ["the verification link", "/verify-email"],
    ["a social sign-in that links the account", "/callback/:id"],
    ["a user's own profile", "/update-user"],
  ])("does not change %s", async (_, path) => {
    expect(
      await unverifyChangedDashAddress(
        { email: `other@${emailDomain}`, emailVerified: true },
        { path, context: {} },
      ),
    ).toBeUndefined()
  })

  it("does not change a dashboard update that writes no address", async () => {
    expect(
      await unverifyChangedDashAddress(
        { emailVerified: true },
        dashUpdate({ userId }),
      ),
    ).toBeUndefined()
    expect(
      await unverifyChangedDashAddress({ name: "Ada" }, null),
    ).toBeUndefined()
  })
})
