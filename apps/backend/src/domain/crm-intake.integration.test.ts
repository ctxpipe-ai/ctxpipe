import { createEmailVerificationToken } from "better-auth/api"
import { and, desc, eq, inArray, like, or, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { HttpResponse, http, passthrough } from "msw"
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
import { getAuth, resetBetterAuthForTests } from "../auth/config.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import {
  members,
  oauthClients,
  oauthConsents,
  organizations,
  users,
  verifications,
} from "../db/schema/auth.js"
import { connectionDirectory, connections } from "../db/schema/connections.js"
import {
  type CrmMilestone,
  crmIntakeOutbox,
} from "../db/schema/crm_intake_outbox.js"
import { earlyAccessInviteRedemptions } from "../db/schema/early_access_invite_redemptions.js"
import { repositories } from "../db/schema/repositories.js"
import { upsertConnectionDirectory } from "../models/connection-directory.js"
import {
  backfillCrmIntake,
  recordOrgMilestone,
  recordSignupForCrm,
  recordUserMilestone,
  recordWaitlistForCrm,
  REFUSED_ALERT_MESSAGE,
  STALE_ALERT_MESSAGE,
  sendDueCrmRows,
  startCrmIntakeSender,
} from "./crm-intake.js"

const base = "http://localhost:3000"
const intakeUrl = "https://crm.example.test/intake/v1/contacts"
const eventsUrl = "https://crm.example.test/intake/v1/events"
const target = {
  url: intakeUrl,
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
}
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const emailDomain = `crm-${suffix}.example.com`
const personName = `Ada Testperson ${suffix}`

type Posted = {
  url: string
  headers: Headers
  body: Record<string, unknown>
}
const posted: Posted[] = []
let reply: () => Response | Promise<Response> = () =>
  new Response(null, { status: 202 })
const server = useMswServer()

const events: Record<string, unknown>[] = []

/** No log event holds the email or the name of a test user. */
function expectNoUserData() {
  const logged = JSON.stringify(events)
  expect(logged).not.toContain(emailDomain)
  expect(logged).not.toContain(personName)
}

let userCount = 0
/** A user row made directly, with a made-up id and a verified email. */
async function newUser(
  emailVerified = true,
): Promise<{ id: string; email: string }> {
  userCount++
  const user = {
    id: `user_crm_${suffix}_${userCount}`,
    email: `person-${userCount}@${emailDomain}`,
  }
  await getSystemDb()
    .insert(users)
    .values({ ...user, name: personName, emailVerified })
  return user
}

/** A due sign-up row for a new user, which the hook wrote. */
async function dueRow(
  fields: Partial<typeof crmIntakeOutbox.$inferInsert> = {},
  emailVerified = true,
) {
  const user = await newUser(emailVerified)
  await recordSignupForCrm({ id: user.id, createdAt: new Date() })
  const [made] = await getSystemDb()
    .update(crmIntakeOutbox)
    .set({ nextAttemptAt: new Date(Date.now() - 1000), ...fields })
    .where(eq(crmIntakeOutbox.userId, user.id))
    .returning({ id: crmIntakeOutbox.id })
  if (!made) throw new Error("the hook wrote no row")
  return { id: made.id, user }
}

const orgIds: string[] = []
/** An organization with these members, by user id and role. */
async function addOrganization(name: string, roles: Record<string, string>) {
  const id = `org_crm_${suffix}_${orgIds.length}`
  await getSystemDb()
    .insert(organizations)
    .values({
      id,
      name,
      slug: `crm-${suffix}-${orgIds.length}`,
      createdAt: new Date(),
    })
  orgIds.push(id)
  await getSystemDb()
    .insert(members)
    .values(
      Object.entries(roles).map(([userId, role]) => ({
        id: `mbr_${id}_${userId}`,
        organizationId: id,
        userId,
        role,
        createdAt: new Date(),
      })),
    )
  return id
}

/** An organization with an owner and a plain member, each a new user. */
async function newOrganization() {
  const owner = await newUser()
  const member = await newUser()
  const id = await addOrganization("Milestone Org", {
    [owner.id]: "owner",
    [member.id]: "member",
  })
  return { id, owner, member }
}

/** The milestone rows of a user, by event. */
async function milestones(userId: string) {
  const rows = await getSystemDb()
    .select()
    .from(crmIntakeOutbox)
    .where(eq(crmIntakeOutbox.userId, userId))
  return Object.fromEntries(
    rows.filter((r) => r.source !== "app-signup").map((r) => [r.source, r]),
  ) as Partial<Record<CrmMilestone, (typeof rows)[number]>>
}

/** The stored config of an installed GitHub connection. */
const githubInstalled = {
  installationId: 4242,
  ingestAllRepositories: false,
  includeFutureRepos: false,
}
/** The stored config of a GitHub connection whose install is not done. */
const githubDraft = { ingestAllRepositories: false, includeFutureRepos: false }

/** Hosted production, where the app records for the CRM. */
function inProduction() {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
  vi.stubEnv("CRM_INTAKE_URL", intakeUrl)
}

/** The bodies of the contacts posted for a user, in their order. */
function contactsOf(userId: string) {
  return posted.filter((p) => p.body.externalId === userId).map((p) => p.body)
}

const authSecret = "crm-intake-test-secret-of-32-chars-at-least"
/** Better Auth of a deployment, with its database hooks. */
function authIn(deployment = "production") {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", deployment)
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
  vi.stubEnv("CRM_INTAKE_URL", intakeUrl)
  vi.stubEnv("AUTH_BASE_URL", base)
  vi.stubEnv("AUTH_SECRET", authSecret)
  // No email transport: the sign-up needs no verification.
  vi.stubEnv("EMAIL_FROM_ADDRESS", "")
  resetBetterAuthForTests()
  return getAuth()
}

/** A user write through Better Auth, as the dashboard plugin makes it. */
async function updateThroughAuth(
  userId: string,
  data: { emailVerified?: boolean; name?: string },
) {
  const { internalAdapter } = await authIn().$context
  await internalAdapter.updateUser(userId, data)
}

/** The sign-up time of a user, as its contact sends it. */
async function signedUpAt(userId: string) {
  const [user] = await getSystemDb()
    .select({ createdAt: users.createdAt })
    .from(users)
    .where(eq(users.id, userId))
  return user?.createdAt.toISOString()
}

/** The sign-up row of a user. */
async function signupRow(userId: string) {
  const [found] = await getSystemDb()
    .select()
    .from(crmIntakeOutbox)
    .where(
      and(
        eq(crmIntakeOutbox.userId, userId),
        eq(crmIntakeOutbox.source, "app-signup"),
      ),
    )
  return found
}

async function row(id: string) {
  const [found] = await getSystemDb()
    .select()
    .from(crmIntakeOutbox)
    .where(eq(crmIntakeOutbox.id, id))
  return found
}

describe("CRM intake outbox (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initDb(process.env.DATABASE_URL)
    // The events go to the global drain, as in production.
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        events.push(ctx.event as Record<string, unknown>)
      },
    })
  })

  // The clock of a pass runs with the time: a test stops it, and moves it.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    posted.length = 0
    reply = () => new Response(null, { status: 202 })
    const handler = async ({ request }: { request: Request }) => {
      posted.push({
        url: request.url,
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      })
      return reply()
    }
    server.use(http.post(intakeUrl, handler), http.post(eventsUrl, handler))
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
    initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
    try {
      for (const orgId of orgIds)
        await withOrgDbContext(orgId, (db) =>
          db.delete(repositories).where(eq(repositories.orgId, orgId)),
        )
      if (orgIds.length > 0)
        await getSystemDb()
          .delete(connectionDirectory)
          .where(inArray(connectionDirectory.orgId, orgIds))
      await getSystemDb()
        .delete(oauthClients)
        .where(like(oauthClients.clientId, `crm-${suffix}%`))
      await getSystemDb()
        .delete(organizations)
        .where(like(organizations.slug, `crm-${suffix}%`))
      // The outbox rows go with their users.
      await getSystemDb()
        .delete(users)
        .where(like(users.email, `%@${emailDomain}`))
    } finally {
      await closeDb()
    }
  })

  describe("the sign-up hook", () => {
    function signUpIn(deployment: string) {
      authIn(deployment)
      userCount++
      return getAuth().handler(
        new Request(`${base}/.auth/api/v1/auth/sign-up/email`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json" },
          body: JSON.stringify({
            name: personName,
            email: `signup-${userCount}@${emailDomain}`,
            password: "crm-intake-password-1",
          }),
        }),
      )
    }

    it("writes an outbox row for each new user in production and sends nothing", async () => {
      const response = await signUpIn("production")
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as {
        user: { id: string; email: string; createdAt: string }
      }

      const [outbox] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, user.id))
      // The row keeps no address and no name: the send reads the account.
      expect(outbox).toMatchObject({
        attempts: 0,
        sentAt: null,
        occurredAt: new Date(user.createdAt),
        payload: null,
      })
      // The first send waits for the onboarding.
      expect(outbox?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())
      expect(posted).toEqual([])
    })

    it("records each sign-up and sends nothing in the cutover environment: the intake URL with no Access variables", async () => {
      events.length = 0
      // The worker of the cutover has `CRM_INTAKE_URL` and neither Access
      // variable: they are not set, not empty.
      vi.stubEnv("CRM_INTAKE_ACCESS_CLIENT_ID", undefined)
      vi.stubEnv("CRM_INTAKE_ACCESS_CLIENT_SECRET", undefined)
      const response = await signUpIn("production")
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as { user: { id: string } }
      expect("CRM_INTAKE_ACCESS_CLIENT_ID" in process.env).toBe(false)
      expect("CRM_INTAKE_ACCESS_CLIENT_SECRET" in process.env).toBe(false)
      expect(process.env.CRM_INTAKE_URL).toBe(intakeUrl)
      const waiting = await dueRow()

      expect(startCrmIntakeSender(process.env)).toBeUndefined()
      expect(posted).toEqual([])
      expect(await signupRow(user.id)).toMatchObject({
        attempts: 0,
        sentAt: null,
      })
      expect(await row(waiting.id)).toMatchObject({
        attempts: 0,
        lastStatus: null,
      })
      expect(events).toContainEqual(
        expect.objectContaining({ step: "crm-intake.config", level: "error" }),
      )
    })

    it("writes no row on a preview", async () => {
      const response = await signUpIn("pr-42")
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as { user: { id: string } }
      expect(
        await getSystemDb()
          .select()
          .from(crmIntakeOutbox)
          .where(eq(crmIntakeOutbox.userId, user.id)),
      ).toEqual([])
    })

    it("does not throw when the insert fails, and logs no user data", async () => {
      events.length = 0
      // No user has this id, so the foreign key refuses the row.
      await expect(
        recordSignupForCrm({
          id: `user_crm_${suffix}_missing`,
          createdAt: new Date(),
        }),
      ).resolves.toBeUndefined()

      const failure = events.find((e) => e.step === "crm-intake.record")
      expect(failure).toMatchObject({ level: "error", sqlState: "23503" })
      expectNoUserData()
    })
  })

  describe("the sender", () => {
    it("takes the company again after a try as not verified", async () => {
      reply = () => new Response(null, { status: 503 })
      const { id, user } = await dueRow()
      const orgId = await addOrganization("Before Ltd", { [user.id]: "member" })
      const now = new Date()
      await sendDueCrmRows(target, now)
      await updateThroughAuth(user.id, { emailVerified: false })
      await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))
      expect((await row(id))?.payload).toBeNull()
      await getSystemDb()
        .update(organizations)
        .set({ name: "After Ltd" })
        .where(eq(organizations.id, orgId))
      await updateThroughAuth(user.id, { emailVerified: true })
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date(now.getTime() + 7_200_000))
      expect(contactsOf(user.id).map((c) => c.company ?? null)).toEqual([
        "Before Ltd",
        null,
        "After Ltd",
      ])
    })

    it("keeps the company of the first verified try for each later try", async () => {
      reply = () => new Response(null, { status: 503 })
      const { id, user } = await dueRow()
      const orgId = await addOrganization("First Name Ltd", {
        [user.id]: "member",
      })
      const now = new Date()
      await sendDueCrmRows(target, now)
      await getSystemDb()
        .update(organizations)
        .set({ name: "Renamed Ltd" })
        .where(eq(organizations.id, orgId))
      await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))

      const bodies = posted
        .filter((p) => p.body.externalId === user.id)
        .map((p) => p.body)
      expect(bodies).toHaveLength(2)
      expect(bodies[1]).toEqual(bodies[0])
      expect(bodies[0]?.company).toBe("First Name Ltd")
      expect(await row(id)).toMatchObject({
        attempts: 2,
        payload: { emailVerified: true, company: "First Name Ltd" },
      })
    })

    it("cuts a long name to 200 characters, and refuses a body over 16 KiB without sending it", async () => {
      events.length = 0
      const { user } = await dueRow()
      // 4-byte characters: the cut counts characters, not bytes.
      await getSystemDb()
        .update(users)
        .set({ name: "\u{1F600}".repeat(300) })
        .where(eq(users.id, user.id))
      const huge = `${"x".repeat(16 * 1024)}@${emailDomain}`
      await recordWaitlistForCrm(huge)
      const now = new Date()
      await sendDueCrmRows(target, now)

      expect(contactsOf(user.id)[0]?.name).toBe("\u{1F600}".repeat(200))
      const [tooLarge] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(sql`${crmIntakeOutbox.payload} ->> 'email' = ${huge}`)
      expect(tooLarge).toMatchObject({ failedAt: now, lastStatus: "too_large" })
      expect(posted.find((p) => p.body.email === huge)).toBeUndefined()
      expectNoUserData()
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.id, tooLarge?.id ?? ""))
    })

    it("sends a due row with the Access token and the user's organization, then keeps only its email state", async () => {
      const { id, user } = await dueRow()
      await addOrganization("Analytical Engines", { [user.id]: "member" })

      const now = new Date()
      expect(await sendDueCrmRows(target, now)).toMatchObject({ sent: 1 })

      const request = posted.find((p) => p.body.externalId === user.id)
      expect(request?.headers.get("cf-access-client-id")).toBe("test-client-id")
      expect(request?.headers.get("cf-access-client-secret")).toBe(
        "test-client-secret",
      )
      expect(request?.body).toEqual({
        source: "app-signup",
        email: user.email,
        name: personName,
        occurredAt: await signedUpAt(user.id),
        externalId: user.id,
        emailVerified: true,
        company: "Analytical Engines",
      })
      expect(await row(id)).toMatchObject({
        sentAt: now,
        lastStatus: "202",
        payload: { emailVerified: true },
        attempts: 1,
      })
      expectNoUserData()

      // A sent row is not sent again.
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 86_400_000))
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
    })

    it("sends the CRM invite that made the account, as the account has it at the send", async () => {
      const { user } = await dueRow({}, false)
      const inviteId = `inv_crm_${suffix}_${userCount}`
      await getSystemDb()
        .insert(earlyAccessInviteRedemptions)
        .values({ inviteId, userId: user.id })
      try {
        await sendDueCrmRows(target, new Date())
        expect(contactsOf(user.id)).toEqual([
          expect.objectContaining({ inviteId, emailVerified: false }),
        ])
      } finally {
        await getSystemDb()
          .delete(earlyAccessInviteRedemptions)
          .where(eq(earlyAccessInviteRedemptions.inviteId, inviteId))
      }
    })

    it("sends a waitlist row, which has no user, as app-waitlist at once", async () => {
      const email = `waitlist-${suffix}@${emailDomain}`
      await recordWaitlistForCrm(email)
      const now = new Date()
      await sendDueCrmRows(target, now)

      expect(posted.find((p) => p.body.email === email)?.body).toEqual({
        source: "app-waitlist",
        email,
        occurredAt: expect.any(String),
      })
      const [sent] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.source, "app-waitlist"))
        .orderBy(desc(crmIntakeOutbox.createdAt))
        .limit(1)
      expect(sent).toMatchObject({ userId: null, sentAt: now, payload: null })
      expectNoUserData()
    })

    it.each([
      ["a 503", () => new Response(null, { status: 503 }), "503"],
      ["a 429", () => new Response(null, { status: 429 }), "429"],
    ])(
      "tries again later with backoff after %s",
      async (_, response, status) => {
        reply = response
        const { id } = await dueRow({ attempts: 2 })
        const now = new Date()
        await sendDueCrmRows(target, now)
        // The third try failed: the next one waits 4 minutes.
        expect(await row(id)).toMatchObject({
          attempts: 3,
          lastStatus: status,
          sentAt: null,
          failedAt: null,
          nextAttemptAt: new Date(now.getTime() + 240_000),
        })
        await getSystemDb()
          .delete(crmIntakeOutbox)
          .where(eq(crmIntakeOutbox.id, id))
      },
    )

    it("stops a refused row and alerts", async () => {
      events.length = 0
      reply = () =>
        HttpResponse.json({ error: "invalid body" }, { status: 400 })
      const { id, user } = await dueRow()
      const now = new Date()
      await sendDueCrmRows(target, now)
      expect(await row(id)).toMatchObject({ failedAt: now, lastStatus: "400" })
      expect(events).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: REFUSED_ALERT_MESSAGE,
          status: "400",
        }),
      )
      // The alert names no row: a reopened row would link its refusals.
      expect(
        events.find((e) => e.message === REFUSED_ALERT_MESSAGE),
      ).not.toHaveProperty("outboxId")
      expectNoUserData()

      // A refused row is not sent again.
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 86_400_000))
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
    })

    it("sends an unverified sign-up with no name and no company, and nothing more while the user stays unverified", async () => {
      const { id, user } = await dueRow({}, false)
      await addOrganization("Unproven Ltd", { [user.id]: "member" })
      const now = new Date()
      await sendDueCrmRows(target, now)
      await sendDueCrmRows(target, new Date(now.getTime() + 3 * 86_400_000))
      expect(contactsOf(user.id)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          occurredAt: await signedUpAt(user.id),
          externalId: user.id,
          emailVerified: false,
        },
      ])
      expect(await row(id)).toMatchObject({
        sentAt: now,
        payload: { emailVerified: false },
      })
      expectNoUserData()
    })

    it("sends one verified contact, and adds no row, when the user verifies before the sign-up was sent", async () => {
      reply = () => new Response(null, { status: 503 })
      const { user } = await dueRow({}, false)
      const now = new Date()
      await sendDueCrmRows(target, now)
      await updateThroughAuth(user.id, { emailVerified: true })
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))
      await sendDueCrmRows(target, new Date(now.getTime() + 7_200_000))

      expect(contactsOf(user.id)).toEqual([
        expect.objectContaining({ emailVerified: false }),
        expect.objectContaining({ emailVerified: true, name: personName }),
      ])
      expect(
        await getSystemDb().$count(
          crmIntakeOutbox,
          eq(crmIntakeOutbox.userId, user.id),
        ),
      ).toBe(1)
    })

    it("sends an account that waited for weeks with no stale alert, its milestones after it, also when the first try fails", async () => {
      inProduction()
      events.length = 0
      const now = new Date()
      const longAgo = new Date(now.getTime() - 30 * 86_400_000)
      const { user } = await dueRow(
        { createdAt: longAgo, nextAttemptAt: longAgo },
        false,
      )
      await recordUserMilestone(user.id, "mcp-connected")
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ createdAt: longAgo, nextAttemptAt: longAgo })
        .where(eq(crmIntakeOutbox.userId, user.id))

      reply = () => new Response(null, { status: 429 })
      await sendDueCrmRows(target, now)
      reply = () => new Response(null, { status: 202 })
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 60_000))
      expect(
        posted
          .filter((p) =>
            [p.body.externalId, p.body.appUserId].includes(user.id),
          )
          .map((p) => p.url),
      ).toEqual([intakeUrl, eventsUrl])

      // A verification weeks later is no stale row either.
      await updateThroughAuth(user.id, { emailVerified: true })
      reply = () => new Response(null, { status: 503 })
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 21 * 86_400_000))
      expect(contactsOf(user.id)).toEqual([
        expect.objectContaining({ emailVerified: true }),
      ])
      expect(
        events.find((e) => e.message === STALE_ALERT_MESSAGE),
      ).toBeUndefined()
      await getSystemDb().delete(users).where(eq(users.id, user.id))
    })

    it("alerts at the 30th failed try, which is 24 hours after the first, and not before", async () => {
      events.length = 0
      reply = () => new Response(null, { status: 503 })
      const { id } = await dueRow({ attempts: 28 })
      const now = new Date()
      const stale = () =>
        events.filter((e) => e.message === STALE_ALERT_MESSAGE)
      await sendDueCrmRows(target, now)
      expect(stale()).toEqual([])
      await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))
      expect(stale()).toEqual([
        expect.objectContaining({ level: "error", stale: 1 }),
      ])
      expectNoUserData()
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.id, id))
    })

    it("sends the address that the account has at the send, and its state, when they change between two tries", async () => {
      reply = () => new Response(null, { status: 503 })
      const { user } = await dueRow()
      await addOrganization("Proven Ltd", { [user.id]: "member" })
      const now = new Date()
      await sendDueCrmRows(target, now)
      const email = `changed-${suffix}@${emailDomain}`
      await getSystemDb()
        .update(users)
        .set({ email, emailVerified: false })
        .where(eq(users.id, user.id))
      reply = () => new Response(null, { status: 202 })
      const later = new Date(now.getTime() + 3_600_000)
      await sendDueCrmRows(target, later)

      const sent = {
        source: "app-signup",
        occurredAt: await signedUpAt(user.id),
        externalId: user.id,
      }
      const proven = { name: personName, company: "Proven Ltd" }
      expect(contactsOf(user.id)).toEqual([
        { ...sent, ...proven, email: user.email, emailVerified: true },
        { ...sent, email, emailVerified: false },
      ])
    })
  })

  describe("a change after the send", () => {
    /** A user whose contact the CRM accepted, in an organization. */
    async function delivered(emailVerified: boolean) {
      const { user } = await dueRow({}, emailVerified)
      await addOrganization("Changed Ltd", { [user.id]: "member" })
      await sendDueCrmRows(target, new Date())
      return user
    }
    const verifiedContact = async (userId: string, email: string) => ({
      source: "app-signup",
      email,
      name: personName,
      occurredAt: await signedUpAt(userId),
      externalId: userId,
      emailVerified: true,
      company: "Changed Ltd",
    })

    it("sends the account again in full when the user verifies through the link", async () => {
      const user = await delivered(false)
      const token = await createEmailVerificationToken(authSecret, user.email)
      const response = await authIn().handler(
        new Request(`${base}/.auth/api/v1/auth/verify-email?token=${token}`),
      )
      expect(response.status).toBe(200)
      await sendDueCrmRows(target, new Date())

      expect(contactsOf(user.id).slice(1)).toEqual([
        await verifiedContact(user.id, user.email),
      ])
      // The outbox keeps no copy of the email or the name after that.
      const rows = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, user.id))
      expect(rows.map((r) => [r.source, r.sentAt === null, r.payload])).toEqual(
        [["app-signup", false, { emailVerified: true }]],
      )
      expectNoUserData()
      // The same state sends nothing more.
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id)).toHaveLength(2)
    })

    it("sends the account again in full when a password reset verifies it", async () => {
      const user = await delivered(false)
      const token = `crm-reset-${suffix}-${userCount}`
      await getSystemDb()
        .insert(verifications)
        .values({
          id: `ver_crm_${suffix}_${userCount}`,
          identifier: `reset-password:${token}`,
          value: user.id,
          expiresAt: new Date(Date.now() + 3_600_000),
        })
      const response = await authIn().handler(
        new Request(`${base}/.auth/api/v1/auth/reset-password`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json" },
          body: JSON.stringify({ newPassword: "crm-intake-password-2", token }),
        }),
      )
      expect(response.status).toBe(200)
      await sendDueCrmRows(target, new Date())

      expect(contactsOf(user.id).slice(1)).toEqual([
        await verifiedContact(user.id, user.email),
      ])
    })

    it("sends the account as not verified, with no name, when the verification is taken back", async () => {
      const user = await delivered(true)
      await updateThroughAuth(user.id, { emailVerified: false })
      await sendDueCrmRows(target, new Date())

      expect(contactsOf(user.id).slice(1)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          occurredAt: await signedUpAt(user.id),
          externalId: user.id,
          emailVerified: false,
        },
      ])
    })

    it("finds a change that no code queued: a direct write of the state", async () => {
      const user = await delivered(true)
      await getSystemDb()
        .update(users)
        .set({ emailVerified: false })
        .where(eq(users.id, user.id))
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id).map((c) => c.emailVerified)).toEqual([
        true,
        false,
      ])
    })

    it("sends a change that comes while the send of an earlier change runs", async () => {
      const user = await delivered(true)
      await updateThroughAuth(user.id, { emailVerified: false })
      reply = async () => {
        // The verification commits before this send of the earlier state ends.
        if (contactsOf(user.id).length === 2)
          await updateThroughAuth(user.id, { emailVerified: true })
        return new Response(null, { status: 202 })
      }
      await sendDueCrmRows(target, new Date())
      await sendDueCrmRows(target, new Date())

      expect(contactsOf(user.id).map((c) => c.emailVerified)).toEqual([
        true,
        false,
        true,
      ])
    })

    /**
     * A worker sends the older state slowly and outlives its claim; the user
     * verifies; a second worker takes the row. Returns the bodies in the
     * order that they landed, and the slow pass, which ends after `release`.
     */
    async function slowSendOfOlderState(answer: () => Response) {
      const user = await delivered(true)
      await updateThroughAuth(user.id, { emailVerified: false })
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const landed: unknown[] = []
      server.use(
        http.post(intakeUrl, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>
          posted.push({ url: request.url, headers: request.headers, body })
          if (body.externalId !== user.id)
            return new Response(null, { status: 202 })
          if (body.emailVerified === false) {
            await held
            landed.push(body.emailVerified)
            return answer()
          }
          landed.push(body.emailVerified)
          return new Response(null, { status: 202 })
        }),
      )
      const start = new Date()
      const first = sendDueCrmRows(target, start)
      await vi.waitFor(() => expect(contactsOf(user.id)).toHaveLength(2))
      await updateThroughAuth(user.id, { emailVerified: true })
      // After the claim of 2 minutes, a second worker takes the row. The
      // older send can still land after a newer one: it sends nothing.
      await sendDueCrmRows(target, new Date(start.getTime() + 3 * 60_000))
      expect(contactsOf(user.id)).toHaveLength(2)
      expect((await signupRow(user.id))?.lastStatus).toMatch(/^overlap:/)
      return { user, landed, release, first }
    }

    it.each([
      ["an acceptance", 202],
      ["a refusal", 400],
      ["an error of the intake", 503],
    ])(
      "ends the hold when the slow worker gets %s, and then sends the newest state",
      async (_, code) => {
        const { user, landed, release, first } = await slowSendOfOlderState(
          () => new Response(null, { status: code }),
        )
        release()
        await first
        // The late outcome is the row's outcome: its send has ended.
        expect((await signupRow(user.id))?.lastStatus).toBe(String(code))
        expect(landed).toEqual([false])
        await sendDueCrmRows(target, new Date(Date.now() + 3_600_000))
        expect(landed).toEqual([false, true])
        expect(await signupRow(user.id)).toMatchObject({
          lastStatus: "202",
          payload: { emailVerified: true },
        })
        expect((await signupRow(user.id))?.sentAt).not.toBeNull()
      },
    )

    it("keeps the contact held for an operator when the slow worker gets no answer, and sends it when the operator makes it due", async () => {
      events.length = 0
      const { user, landed, release, first } = await slowSendOfOlderState(() =>
        HttpResponse.error(),
      )
      release()
      await first
      const { id } = (await signupRow(user.id)) ?? {}
      expect(events).toContainEqual(
        expect.objectContaining({
          message: STALE_ALERT_MESSAGE,
          // The held row counts in `stale` with few tries.
          stale: 1,
          held: 1,
        }),
      )
      await sendDueCrmRows(target, new Date(Date.now() + 86_400_000))
      expect(landed).toEqual([false])
      // The recovery of `STALE_ALERT_MESSAGE`: it changes only the exact hold
      // that the operator checked.
      const seen = (await signupRow(user.id))?.lastStatus ?? ""
      expect(seen).toMatch(/^overlap:\d+:\d+$/)
      const recover = (status: string) =>
        getSystemDb().execute(
          sql`update crm_intake_outbox set next_attempt_at = now() where id = ${id} and last_status = ${status}`,
        )
      expect((await recover(`${seen}0`)).rowCount).toBe(0)
      expect((await recover(seen)).rowCount).toBe(1)
      await sendDueCrmRows(target, new Date(Date.now() + 86_400_000))
      expect(landed).toEqual([false, true])
      expect((await signupRow(user.id))?.sentAt).not.toBeNull()
    })

    /** The error of a fetch that failed with `cause`, as Node's fetch gives it. */
    function fetchFailed(cause: Error) {
      return new TypeError("fetch failed", { cause })
    }
    /** A failed system call, as Node's net module gives it. */
    function syscallError(code: string, syscall: string) {
      return Object.assign(new Error(`${syscall} ${code}`), { code, syscall })
    }

    it.each([
      [
        "an intake that it could not reach",
        { ...target, url: "http://127.0.0.1:59999/intake/v1/contacts" },
        undefined,
        "unreached",
      ],
      [
        "a temporary failure of the name lookup",
        target,
        syscallError("EAI_AGAIN", "getaddrinfo"),
        "unreached",
      ],
      [
        "a timeout of the connect step",
        target,
        syscallError("ETIMEDOUT", "connect"),
        "unreached",
      ],
      [
        "a failed connect to each address",
        target,
        new AggregateError([
          syscallError("ETIMEDOUT", "connect"),
          syscallError("ECONNREFUSED", "connect"),
        ]),
        "unreached",
      ],
      ["a 503 of the intake", target, undefined, "503"],
    ])(
      "tries a contact again after %s, as no write of it can land",
      async (_, first, cause, status) => {
        // A real connection to a port where nothing listens.
        if (first !== target)
          server.use(http.post(first.url, () => passthrough()))
        if (cause)
          vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
            fetchFailed(cause),
          )
        reply = () => new Response(null, { status: 503 })
        const { user } = await dueRow()
        const now = new Date()
        await sendDueCrmRows(first, now)
        expect((await signupRow(user.id))?.lastStatus).toBe(status)
        reply = () => new Response(null, { status: 202 })
        await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))
        expect((await signupRow(user.id))?.sentAt).not.toBeNull()
      },
    )

    it.each([
      ["a timeout after the connect", syscallError("ETIMEDOUT", "read")],
      [
        "an error of one address that can follow a connect",
        new AggregateError([
          syscallError("ECONNREFUSED", "connect"),
          syscallError("ECONNRESET", "read"),
        ]),
      ],
    ])("holds a contact after %s", async (_, cause) => {
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(fetchFailed(cause))
      const { user } = await dueRow()
      await sendDueCrmRows(target, new Date())
      expect((await signupRow(user.id))?.lastStatus).toMatch(/^overlap:\d+:1$/)
      await getSystemDb().delete(users).where(eq(users.id, user.id))
    })

    it.each([
      ["a gateway timeout", 504, true],
      ["a bad gateway", 502, true],
      ["an origin that the edge could not resolve", 530, false],
    ])(
      "after %s, holds a contact only when the request can still land",
      async (_, code, holds) => {
        reply = () => new Response(null, { status: code })
        const { user } = await dueRow()
        await sendDueCrmRows(target, new Date())
        const after = await signupRow(user.id)
        if (holds) expect(after?.lastStatus).toMatch(/^overlap:\d+:1$/)
        else expect(after?.lastStatus).toBe(String(code))
        await getSystemDb().delete(users).where(eq(users.id, user.id))
      },
    )

    it.each([["timeout"], ["network"], ["504"], ["sending"]])(
      "sends a contact that the release before left with %s: the pause drained its sends",
      async (status) => {
        const { user } = await dueRow({ lastStatus: status, attempts: 3 })
        await sendDueCrmRows(target, new Date())
        // Only a claim of this release that ended without an outcome holds.
        if (status === "sending")
          expect((await signupRow(user.id))?.lastStatus).toMatch(/^overlap:/)
        else expect(contactsOf(user.id)).toHaveLength(1)
        await getSystemDb().delete(users).where(eq(users.id, user.id))
      },
    )

    it("tries again, with no hold, when reading the contact fails before the post", async () => {
      const { id, user } = await dueRow()
      await addOrganization("Locked Ltd", { [user.id]: "member" })
      // A pool of this test whose sessions wait at most 300 ms for a lock.
      const url = new URL(process.env.DATABASE_URL ?? "")
      url.searchParams.set("options", "-c lock_timeout=300")
      await closeDb()
      initDb(url.toString())
      try {
        await getSystemDb().transaction(async (tx) => {
          await tx.execute(sql`lock table members in access exclusive mode`)
          await sendDueCrmRows(target, new Date())
        })
      } finally {
        await closeDb()
        initDb(process.env.DATABASE_URL ?? "")
      }
      expect(contactsOf(user.id)).toEqual([])
      const after = await row(id)
      expect(after).toMatchObject({ lastStatus: "unsent", sentAt: null })
      expect(after?.nextAttemptAt.getTime()).toBeLessThan(
        new Date("9999-01-01").getTime(),
      )
      await sendDueCrmRows(target, new Date(Date.now() + 3_600_000))
      expect(contactsOf(user.id)).toHaveLength(1)
    })

    it("holds a contact after a try with no answer, and its milestones wait", async () => {
      inProduction()
      reply = () => HttpResponse.error()
      const { user } = await dueRow()
      await recordUserMilestone(user.id, "mcp-connected")
      const now = new Date()
      await sendDueCrmRows(target, now)
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date(now.getTime() + 3_600_000))
      expect(
        posted.filter((p) =>
          [p.body.externalId, p.body.appUserId].includes(user.id),
        ),
      ).toHaveLength(1)
      // The hold names the claim of the send that can still land.
      expect(await signupRow(user.id)).toMatchObject({
        lastStatus: expect.stringMatching(/^overlap:\d+:1$/),
        nextAttemptAt: new Date("9999-12-31T00:00:00.000Z"),
      })
      await getSystemDb().delete(users).where(eq(users.id, user.id))
    })

    /**
     * Runs a pass for a verified user whose organization lookup waits for a
     * lock, and runs `meanwhile` while it waits, after the claim.
     */
    async function lookupWaits(meanwhile: (userId: string) => Promise<void>) {
      const { user } = await dueRow()
      await addOrganization("Slow Lookup Ltd", { [user.id]: "member" })
      const start = new Date()
      let pass: Promise<unknown> | undefined
      await getSystemDb().transaction(async (tx) => {
        await tx.execute(sql`lock table members in access exclusive mode`)
        pass = sendDueCrmRows(target, start)
        await vi.waitFor(async () =>
          expect((await signupRow(user.id))?.lastStatus).toBe("sending"),
        )
        await meanwhile(user.id)
      })
      await pass
      return user
    }

    it("starts no send after its claim ended, and leaves the row due for the next claim", async () => {
      const user = await lookupWaits(async () => {
        vi.setSystemTime(Date.now() + 3 * 60_000)
      })
      // The first claim sent nothing; the pass claimed the row again.
      expect(contactsOf(user.id)).toHaveLength(1)
      expect(await signupRow(user.id)).toMatchObject({
        attempts: 2,
        lastStatus: "202",
      })
    })

    it("ends the hold of a claim that it lost during the lookup, and sends the contact", async () => {
      const user = await lookupWaits(async () => {
        // A second worker takes the row after the claim, and holds it.
        await sendDueCrmRows(target, new Date(Date.now() + 3 * 60_000))
      })
      expect(contactsOf(user.id)).toHaveLength(1)
      expect((await signupRow(user.id))?.sentAt).not.toBeNull()
    })

    it("sends no name and no company when the verification is taken back during the lookup", async () => {
      const user = await lookupWaits(async (userId) => {
        await getSystemDb()
          .update(users)
          .set({ emailVerified: false })
          .where(eq(users.id, userId))
      })
      expect(contactsOf(user.id)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          occurredAt: await signedUpAt(user.id),
          externalId: user.id,
          emailVerified: false,
        },
      ])
    })

    it("claims no more rows after a stop, and ends the row that it sends", async () => {
      const first = await dueRow()
      const second = await dueRow()
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      reply = async () => {
        await held
        return new Response(null, { status: 202 })
      }
      const stop = new AbortController()
      const pass = sendDueCrmRows(target, new Date(), stop.signal)
      await vi.waitFor(() => expect(posted).toHaveLength(1))
      stop.abort()
      release()
      await pass
      const sentRow =
        posted[0]?.body.externalId === first.user.id ? first : second
      const other = sentRow === first ? second : first
      expect((await signupRow(sentRow.user.id))?.sentAt).not.toBeNull()
      expect(await signupRow(other.user.id)).toMatchObject({
        attempts: 0,
        lastStatus: null,
      })
    })

    it("keeps a refused contact refused until the state changes again", async () => {
      const user = await delivered(true)
      await updateThroughAuth(user.id, { emailVerified: false })
      reply = () => new Response(null, { status: 400 })
      await sendDueCrmRows(target, new Date())
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date())
      expect(await signupRow(user.id)).toMatchObject({
        lastStatus: "400",
        payload: { emailVerified: false },
      })
      expect(contactsOf(user.id)).toHaveLength(2)

      await updateThroughAuth(user.id, { emailVerified: true })
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id).map((c) => c.emailVerified)).toEqual([
        true,
        false,
        true,
      ])
    })

    it("sends a refused unverified sign-up again when the user verifies, and its milestones only after the intake accepts it", async () => {
      inProduction()
      reply = () => new Response(null, { status: 400 })
      const { user } = await dueRow({}, false)
      await recordUserMilestone(user.id, "mcp-connected")
      await sendDueCrmRows(target, new Date())
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date())
      const sentFor = () =>
        posted
          .filter((p) =>
            [p.body.externalId, p.body.appUserId].includes(user.id),
          )
          .map((p) => [p.url, p.body.emailVerified])
      expect(sentFor()).toEqual([[intakeUrl, false]])

      // While the contact goes again, its milestones wait for it.
      reply = () => new Response(null, { status: 503 })
      await updateThroughAuth(user.id, { emailVerified: true })
      await sendDueCrmRows(target, new Date())
      expect(sentFor()).toEqual([
        [intakeUrl, false],
        [intakeUrl, true],
      ])
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date(Date.now() + 3_600_000))
      expect(sentFor()).toEqual([
        [intakeUrl, false],
        [intakeUrl, true],
        [intakeUrl, true],
        [eventsUrl, undefined],
      ])
    })

    it("reopens a changed contact once: a second worker that looks for changes during the send leaves it alone", async () => {
      const user = await delivered(true)
      await updateThroughAuth(user.id, { emailVerified: false })
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      reply = async () => {
        await held
        return new Response(null, { status: 202 })
      }
      const first = sendDueCrmRows(target, new Date())
      await vi.waitFor(() => expect(contactsOf(user.id)).toHaveLength(2))
      reply = () => new Response(null, { status: 202 })
      await sendDueCrmRows(target, new Date())
      release()
      await first
      expect(contactsOf(user.id).map((c) => c.emailVerified)).toEqual([
        true,
        false,
      ])
      expect((await signupRow(user.id))?.sentAt).not.toBeNull()
    })

    it("holds a contact whose last claim ended without an outcome, and sends a waitlist contact in that case", async () => {
      events.length = 0
      const user = await delivered(true)
      const email = `left-${suffix}@${emailDomain}`
      await recordWaitlistForCrm(email)
      // A worker that stopped during its send leaves the rows so.
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({
          sentAt: null,
          lastStatus: "sending",
          nextAttemptAt: new Date(Date.now() - 1000),
        })
        .where(
          or(
            eq(crmIntakeOutbox.userId, user.id),
            sql`${crmIntakeOutbox.payload} ->> 'email' = ${email}`,
          ),
        )
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id)).toHaveLength(1)
      const holding = await signupRow(user.id)
      expect(holding).toMatchObject({
        sentAt: null,
        lastStatus: expect.stringMatching(/^overlap:/),
      })
      expect(posted.filter((p) => p.body.email === email)).toHaveLength(1)
      expect(events).toContainEqual(
        expect.objectContaining({
          message: STALE_ALERT_MESSAGE,
          stale: 1,
          held: 1,
        }),
      )
      await getSystemDb().delete(users).where(eq(users.id, user.id))
    })

    it("claims each row with the time of its own claim, also in a pass longer than the claim", async () => {
      const first = await dueRow()
      const second = await dueRow()
      const ours = [first.user.id, second.user.id]
      const leaseLeft: number[] = []
      reply = async () => {
        const userId = posted.at(-1)?.body.externalId
        if (typeof userId === "string" && ours.includes(userId))
          leaseLeft.push(
            ((await signupRow(userId))?.nextAttemptAt.getTime() ?? 0) -
              Date.now(),
          )
        // Each send takes 3 minutes: longer than a claim.
        vi.setSystemTime(Date.now() + 3 * 60_000)
        return new Response(null, { status: 202 })
      }
      await sendDueCrmRows(target, new Date())
      // At each send, its claim has the time left that a claim has.
      expect(leaseLeft).toHaveLength(2)
      for (const left of leaseLeft) expect(left).toBe(2 * 60_000)
    })

    it("does not send again a refusal of an earlier release, also when the state changes", async () => {
      const { id, user } = await dueRow()
      // An earlier release kept the body of the contact that it refused.
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({
          failedAt: new Date(),
          lastStatus: "400",
          payload: {
            email: user.email,
            occurredAt: "2026-11-25T10:00:00.000Z",
          },
        })
        .where(eq(crmIntakeOutbox.id, id))
      await updateThroughAuth(user.id, { emailVerified: false })
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id)).toEqual([])
    })

    it("sends a waiting sign-up row of the release before from the account, and keeps only its email state", async () => {
      const { id, user } = await dueRow()
      await addOrganization("Current Ltd", { [user.id]: "member" })
      // The release before kept the whole contact until the send, and its
      // first try added the company of that time.
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({
          payload: {
            email: `old-${suffix}@${emailDomain}`,
            name: "Old Name",
            occurredAt: "2026-11-25T10:00:00.000Z",
            externalId: user.id,
            company: "Old Ltd",
          },
        })
        .where(eq(crmIntakeOutbox.id, id))
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          name: personName,
          occurredAt: await signedUpAt(user.id),
          externalId: user.id,
          emailVerified: true,
          company: "Current Ltd",
        },
      ])
      expect((await row(id))?.payload).toEqual({ emailVerified: true })
    })

    it("does not send again a contact of an earlier release, unless the user is not verified now", async () => {
      const { id, user } = await dueRow()
      // An earlier release sent only verified contacts, and kept nothing.
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ sentAt: new Date(), payload: null })
        .where(eq(crmIntakeOutbox.id, id))
      await updateThroughAuth(user.id, { name: "A New Name" })
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id)).toEqual([])

      await updateThroughAuth(user.id, { emailVerified: false })
      await sendDueCrmRows(target, new Date())
      expect(contactsOf(user.id).map((c) => c.emailVerified)).toEqual([false])
    })

    it("keeps the tries of an unsent contact when the state changes again, so that the stale alert sees a row that keeps failing", async () => {
      events.length = 0
      const user = await delivered(true)
      reply = () => new Response(null, { status: 503 })
      await updateThroughAuth(user.id, { emailVerified: false })
      await sendDueCrmRows(target, new Date())
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ attempts: 29, nextAttemptAt: new Date() })
        .where(eq(crmIntakeOutbox.userId, user.id))
      await updateThroughAuth(user.id, { emailVerified: true })
      await sendDueCrmRows(target, new Date())
      expect((await signupRow(user.id))?.attempts).toBe(30)
      expect(events.filter((e) => e.message === STALE_ALERT_MESSAGE)).toEqual([
        expect.objectContaining({ level: "error" }),
      ])
      await getSystemDb().delete(users).where(eq(users.id, user.id))
    })
  })

  describe("the milestones", () => {
    it("records a milestone of a user once, due now, with its time only", async () => {
      inProduction()
      const user = await newUser()
      const before = Date.now()
      await recordUserMilestone(user.id, "first-mcp-query")
      await recordUserMilestone(user.id, "first-mcp-query")

      const rows = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, user.id))
      expect(rows).toHaveLength(1)
      // An event holds no content: the row keeps only its time.
      expect(rows[0]).toMatchObject({
        source: "first-mcp-query",
        payload: null,
      })
      expect(rows[0]?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now())
      expect(rows[0]?.occurredAt?.getTime()).toBeGreaterThanOrEqual(before)
    })

    it("records nothing on a preview", async () => {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "pr-42")
      vi.stubEnv("CRM_INTAKE_URL", intakeUrl)
      const user = await newUser()
      await recordUserMilestone(user.id, "mcp-connected")
      expect(await milestones(user.id)).toEqual({})
    })

    it("records a milestone of an organization for its owner, not for a member", async () => {
      inProduction()
      const org = await newOrganization()
      await recordOrgMilestone(org.id, "workspace-ingested")
      expect(Object.keys(await milestones(org.owner.id))).toEqual([
        "workspace-ingested",
      ])
      expect(await milestones(org.member.id)).toEqual({})

      // A second organization of the same owner adds no second row.
      const second = await addOrganization("Second Org", {
        [org.owner.id]: "owner",
      })
      await recordOrgMilestone(second, "workspace-ingested")
      const rows = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(
          and(
            eq(crmIntakeOutbox.userId, org.owner.id),
            eq(crmIntakeOutbox.source, "workspace-ingested"),
          ),
        )
      expect(rows).toHaveLength(1)
    })

    it("records source-connected for the owner once the connection is connected, after the commit, and not for a draft", async () => {
      inProduction()
      const org = await newOrganization()
      const id = `con_crm_${suffix}_${userCount}`
      const [draft] = await withOrgDbContext(org.id, (db) =>
        db
          .insert(connections)
          .values({ id, orgId: org.id, type: "github", config: githubDraft })
          .returning(),
      )
      if (!draft) throw new Error("no connection row")
      // A started connect flow is not a connected source.
      await upsertConnectionDirectory(draft)
      expect(await milestones(org.owner.id)).toEqual({})

      // The install completes inside the caller's org transaction, as in an
      // OAuth callback: the record waits for the commit.
      await withOrgDbContext(org.id, async (db) => {
        await db
          .update(connections)
          .set({ config: githubInstalled })
          .where(eq(connections.id, id))
        await upsertConnectionDirectory(draft)
        expect(await milestones(org.owner.id)).toEqual({})
      })
      expect(Object.keys(await milestones(org.owner.id))).toEqual([
        "source-connected",
      ])
      expect(await milestones(org.member.id)).toEqual({})
    })

    it("records no source-connected when the org transaction rolls back", async () => {
      inProduction()
      const org = await newOrganization()
      await expect(
        withOrgDbContext(org.id, async (db) => {
          const [row] = await db
            .insert(connections)
            .values({
              id: `con_crm_${suffix}_${userCount}`,
              orgId: org.id,
              type: "github",
              config: githubInstalled,
            })
            .returning()
          if (row) await upsertConnectionDirectory(row)
          throw new Error("the install failed")
        }),
      ).rejects.toThrow("the install failed")
      expect(await milestones(org.owner.id)).toEqual({})
    })

    it("records nothing inside an open org transaction, and records at the next call outside it", async () => {
      inProduction()
      const org = await newOrganization()
      await withOrgDbContext(org.id, () =>
        recordOrgMilestone(org.id, "source-connected"),
      )
      expect(await milestones(org.owner.id)).toEqual({})

      await recordOrgMilestone(org.id, "source-connected")
      expect(Object.keys(await milestones(org.owner.id))).toEqual([
        "source-connected",
      ])
    })

    it("sends a milestone after the sign-up, to the events path, as appUserId, event and time only", async () => {
      inProduction()
      const { id: signupId, user } = await dueRow({
        nextAttemptAt: new Date(Date.now() + 3_600_000),
      })
      await recordUserMilestone(user.id, "mcp-connected")
      const now = new Date()

      // The sign-up is not sent yet, so the milestone waits.
      await sendDueCrmRows(target, now)
      expect(posted.find((p) => p.body.appUserId === user.id)).toBeUndefined()
      const waiting = await milestones(user.id)
      expect(waiting["mcp-connected"]).toMatchObject({
        attempts: 0,
        sentAt: null,
      })

      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ nextAttemptAt: new Date(now.getTime() - 1000) })
        .where(eq(crmIntakeOutbox.id, signupId))
      await sendDueCrmRows(target, now)

      const signup = posted.findIndex((p) => p.body.externalId === user.id)
      const event = posted.findIndex((p) => p.body.appUserId === user.id)
      expect(signup).toBeGreaterThanOrEqual(0)
      expect(event).toBeGreaterThan(signup)
      const request = posted[event]
      expect(request?.headers.get("cf-access-client-id")).toBe("test-client-id")
      expect(request?.body).toEqual({
        appUserId: user.id,
        event: "mcp-connected",
        occurredAt: waiting["mcp-connected"]?.occurredAt?.toISOString(),
      })
      expect((await milestones(user.id))["mcp-connected"]).toMatchObject({
        sentAt: now,
        lastStatus: "202",
        payload: null,
      })

      // A sent milestone is not sent again, and is not recorded again.
      posted.length = 0
      await recordUserMilestone(user.id, "mcp-connected")
      await backfillCrmIntake()
      await sendDueCrmRows(target, new Date(now.getTime() + 86_400_000))
      expect(posted.find((p) => p.body.appUserId === user.id)).toBeUndefined()
    })

    it("backfills the sign-up and the milestones of an existing user from the app's data, once", async () => {
      inProduction()
      const org = await newOrganization()
      const connectedAt = new Date("2026-10-01T09:00:00.000Z")
      const ingestedAt = new Date("2026-10-02T09:00:00.000Z")
      const grantedAt = new Date("2026-10-03T09:00:00.000Z")
      await withOrgDbContext(org.id, async (db) => {
        await db.insert(connections).values([
          {
            id: `con_crm_${suffix}_${userCount}_a`,
            orgId: org.id,
            type: "github",
            config: githubInstalled,
            createdAt: new Date("2026-10-05T09:00:00.000Z"),
          },
          {
            id: `con_crm_${suffix}_${userCount}_b`,
            orgId: org.id,
            type: "slack",
            config: { status: "installed", botTokenEnc: "sealed" },
            createdAt: connectedAt,
          },
          {
            // A connect flow that never finished: its time does not count.
            id: `con_crm_${suffix}_${userCount}_c`,
            orgId: org.id,
            type: "github",
            config: githubDraft,
            createdAt: new Date("2026-09-01T09:00:00.000Z"),
          },
        ])
        await db.insert(repositories).values([
          {
            id: `repo_crm_${suffix}_${userCount}_a`,
            orgId: org.id,
            name: "ingested",
            gitUrl: "https://github.com/fixture/ingested.git",
            lastIngestedHash: "a".repeat(40),
            lastIngestedAt: ingestedAt,
          },
          {
            // Never ingested: its time does not count.
            id: `repo_crm_${suffix}_${userCount}_b`,
            orgId: org.id,
            name: "waiting",
            gitUrl: "https://github.com/fixture/waiting.git",
            lastIngestedAt: new Date("2026-09-01T09:00:00.000Z"),
          },
        ])
      })
      const clientId = `crm-${suffix}-client`
      await getSystemDb()
        .insert(oauthClients)
        .values({
          id: clientId,
          clientId,
          redirectUris: ["https://client.example.test/callback"],
        })
      await getSystemDb()
        .insert(oauthConsents)
        .values({
          id: `consent_crm_${suffix}`,
          clientId,
          userId: org.owner.id,
          scopes: ["openid"],
          createdAt: grantedAt,
        })

      await backfillCrmIntake()

      const [signup] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(
          and(
            eq(crmIntakeOutbox.userId, org.owner.id),
            eq(crmIntakeOutbox.source, "app-signup"),
          ),
        )
      expect(signup).toMatchObject({ sentAt: null, payload: null })
      const found = await milestones(org.owner.id)
      expect(
        Object.fromEntries(
          Object.entries(found).map(([event, r]) => [event, r?.occurredAt]),
        ),
      ).toEqual({
        "source-connected": connectedAt,
        "workspace-ingested": ingestedAt,
        "mcp-connected": grantedAt,
      })
      // A member of the organization gets its sign-up row only.
      expect(await milestones(org.member.id)).toEqual({})

      // A second run adds no row.
      const count = () =>
        getSystemDb().$count(
          crmIntakeOutbox,
          inArray(crmIntakeOutbox.userId, [org.owner.id, org.member.id]),
        )
      const before = await count()
      expect(before).toBe(5)
      await backfillCrmIntake()
      expect(await count()).toBe(before)

      // Each backfilled row keeps the time of its milestone in occurred_at,
      // not the time of the backfill, also after the send clears the payload.
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(crmIntakeOutbox.userId, org.owner.id))
      await sendDueCrmRows(target, new Date())
      const sent = await milestones(org.owner.id)
      expect(
        Object.fromEntries(
          Object.entries(sent).map(([event, r]) => [
            event,
            {
              occurredAt: r?.occurredAt,
              sent: r?.sentAt !== null,
              payload: r?.payload,
            },
          ]),
        ),
      ).toEqual({
        "source-connected": {
          occurredAt: connectedAt,
          sent: true,
          payload: null,
        },
        "workspace-ingested": {
          occurredAt: ingestedAt,
          sent: true,
          payload: null,
        },
        "mcp-connected": { occurredAt: grantedAt, sent: true, payload: null },
      })
      expectNoUserData()
    })
  })
})
