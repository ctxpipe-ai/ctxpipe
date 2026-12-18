import { like } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { users } from "../db/schema/auth.js"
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
    try {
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
