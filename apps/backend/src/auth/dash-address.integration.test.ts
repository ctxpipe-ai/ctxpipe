import { runWithEndpointContext } from "@better-auth/core/context"
import { eq, like } from "drizzle-orm"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { users } from "../db/schema/auth.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"
import {
  DASH_EMAIL_CHANGE_REFUSED,
  refuseDashAddressChange,
} from "./dash-address.js"

// The dashboard's address change on hosted production (CTX-2187): the user
// update hook, with the endpoint contexts that Better Auth gives it, and the
// raw adapter write through Better Auth's real handler. No CRM setting is
// set: the check does not depend on them.

const base = "http://localhost:3000"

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

function useDeployment(name: string) {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", name)
  resetBetterAuthForTests()
}

/** A raw adapter call of the dashboard, through the real handler, without its token. */
function executeAdapter(body: Record<string, unknown>) {
  return getAuth().handler(
    new Request(`${base}/.auth/api/v1/auth/dash/execute-adapter`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
}

async function storedEmail() {
  const [user] = await getSystemDb()
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
  return user?.email
}

describe("the address change of the Better Auth dashboard (Postgres)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initDb(process.env.DATABASE_URL)
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("CRM_INTAKE_URL", "")
    vi.stubEnv("BETTER_AUTH_API_KEY", "dash-test")
    await getSystemDb()
      .insert(users)
      .values({ id: userId, name: "Ada Dash", email, emailVerified: true })
  })

  beforeEach(() => useDeployment("production"))

  afterAll(async () => {
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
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

  it("refuses the dashboard's user write through Better Auth's own hook, with no CRM setting", async () => {
    const context = await getAuth().$context
    const dashWrite = (data: { email?: string; name?: string }) =>
      runWithEndpointContext(
        {
          path: "/dash/update-user",
          context: Object.assign(Object.create(context), {
            payload: { userId },
          }),
        },
        () => context.internalAdapter.updateUser(userId, data),
      )
    await expect(dashWrite({ email: `moved@${emailDomain}` })).rejects.toEqual(
      refused,
    )
    expect(await storedEmail()).toBe(email)
    await expect(dashWrite({ name: "Ada Dash" })).resolves.toBeTruthy()
  })

  it.each([
    ["a preview", "pr-1"],
    ["self-host", ""],
  ])("does not refuse a new address on %s", async (_, deployment) => {
    useDeployment(deployment)
    await expect(
      refuseDashAddressChange(
        { email: `moved@${emailDomain}` },
        dashUpdate({ userId }),
      ),
    ).resolves.toBeUndefined()
  })

  it("refuses a raw adapter write of a user's address before the token check", async () => {
    for (const [model, address] of [
      ["user", `moved@${emailDomain}`],
      ["users", `moved@${emailDomain}`],
      // Unchanged: the hook reads no user before the token check.
      ["user", email],
    ]) {
      const response = await executeAdapter({
        action: "update",
        model,
        where: [{ field: "id", value: userId }],
        update: { email: address, emailVerified: true },
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        code: DASH_EMAIL_CHANGE_REFUSED,
      })
    }
    expect(await storedEmail()).toBe(email)
  })

  it("leaves each other raw adapter call to the dashboard's token check", async () => {
    for (const body of [
      {
        action: "update",
        model: "user",
        where: [{ field: "id", value: userId }],
        update: { name: "Ada", emailVerified: false },
      },
      {
        action: "update",
        model: "account",
        where: [{ field: "userId", value: userId }],
        update: { email: `moved@${emailDomain}` },
      },
      { action: "findMany", model: "user", where: [] },
    ])
      expect((await executeAdapter(body)).status).toBe(401)
    useDeployment("pr-1")
    expect(
      (
        await executeAdapter({
          action: "update",
          model: "user",
          where: [{ field: "id", value: userId }],
          update: { email: `moved@${emailDomain}` },
        })
      ).status,
    ).toBe(401)
  })
})
