import { like } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { users } from "../db/schema/auth.js"
import {
  DASH_EMAIL_CHANGE_REFUSED,
  refuseDashAddressChange,
} from "./dash-address.js"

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

const refused = expect.objectContaining({
  body: expect.objectContaining({ code: DASH_EMAIL_CHANGE_REFUSED }),
})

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

  it("refuses a new address, also when the form says that it is verified", async () => {
    for (const data of [
      { email: `moved@${emailDomain}` },
      { email: `moved@${emailDomain}`, emailVerified: true },
    ])
      await expect(
        refuseDashAddressChange(data, dashUpdate({ userId })),
      ).rejects.toEqual(refused)
  })

  it.each([
    ["no token payload", dashUpdate()],
    ["no target in the payload", dashUpdate({})],
    ["a target that no user is", dashUpdate({ userId: `${userId}_missing` })],
  ])("refuses an address written with %s", async (_, context) => {
    await expect(
      refuseDashAddressChange({ email, emailVerified: true }, context),
    ).rejects.toEqual(refused)
  })

  it("keeps the unchanged address, its verification and the other fields editable", async () => {
    for (const data of [
      { email: email.toUpperCase(), emailVerified: true },
      { email, emailVerified: false, name: "Ada" },
      { emailVerified: true },
      { name: "Ada" },
    ])
      await expect(
        refuseDashAddressChange(data, dashUpdate({ userId })),
      ).resolves.toBeUndefined()
  })

  it.each([
    ["the verification link", "/verify-email"],
    ["a social sign-in that links the account", "/callback/:id"],
    ["a user's own profile", "/update-user"],
  ])("does not refuse %s", async (_, path) => {
    await expect(
      refuseDashAddressChange(
        { email: `other@${emailDomain}`, emailVerified: true },
        { path, context: {} },
      ),
    ).resolves.toBeUndefined()
    await expect(
      refuseDashAddressChange({ email: `other@${emailDomain}` }, null),
    ).resolves.toBeUndefined()
  })
})
