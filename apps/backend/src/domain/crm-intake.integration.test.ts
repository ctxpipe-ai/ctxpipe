import { and, desc, eq, inArray, like, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { HttpResponse, http } from "msw"
import {
  afterAll,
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
} from "../db/schema/auth.js"
import { connectionDirectory, connections } from "../db/schema/connections.js"
import {
  type CrmMilestone,
  crmIntakeOutbox,
} from "../db/schema/crm_intake_outbox.js"
import { repositories } from "../db/schema/repositories.js"
import { upsertConnectionDirectory } from "../models/connection-directory.js"
import {
  backfillCrmIntake,
  COMPARE_FAILED_MESSAGE,
  recordOrgMilestone,
  recordSignupForCrm,
  recordUserMilestone,
  recordWaitlistForCrm,
  REFUSED_ALERT_MESSAGE,
  STALE_ALERT_MESSAGE,
  sendDueCompare,
  sendDueCrmRows,
  startCrmIntakeSender,
} from "./crm-intake.js"

const base = "http://localhost:3000"
const intakeUrl = "https://crm.example.test/intake/v1/contacts"
const eventsUrl = "https://crm.example.test/intake/v1/events"
const accountsUrl = "https://crm.example.test/intake/v1/accounts"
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

/** A due outbox row for a new user, as the hook writes it. */
async function dueRow(
  fields: Partial<typeof crmIntakeOutbox.$inferInsert> = {},
  emailVerified = true,
) {
  const user = await newUser(emailVerified)
  const id = `crmo_${suffix}_${userCount}`
  await getSystemDb()
    .insert(crmIntakeOutbox)
    .values({
      id,
      userId: user.id,
      payload: {
        email: user.email,
        name: personName,
        occurredAt: "2026-11-25T10:00:00.000Z",
        externalId: user.id,
      },
      nextAttemptAt: new Date(Date.now() - 1000),
      ...fields,
    })
  return { id, user }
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

async function verify(userId: string) {
  await getSystemDb()
    .update(users)
    .set({ emailVerified: true })
    .where(eq(users.id, userId))
}

/** One pass of a worker task: the due rows, then the compare. */
async function pass(at: Date) {
  const counts = await sendDueCrmRows(target, at)
  await sendDueCompare(target, at)
  return counts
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
    server.use(
      http.post(intakeUrl, handler),
      http.post(eventsUrl, handler),
      http.post(accountsUrl, handler),
    )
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
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", deployment)
      vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
      vi.stubEnv("CRM_INTAKE_URL", intakeUrl)
      vi.stubEnv("AUTH_BASE_URL", base)
      vi.stubEnv("AUTH_SECRET", "crm-intake-test-secret-of-32-chars-at-least")
      // No email transport: the sign-up needs no verification.
      vi.stubEnv("EMAIL_FROM_ADDRESS", "")
      resetBetterAuthForTests()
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
      expect(outbox).toMatchObject({
        attempts: 0,
        sentAt: null,
        occurredAt: new Date(user.createdAt),
        payload: {
          email: user.email,
          name: personName,
          occurredAt: new Date(user.createdAt).toISOString(),
          externalId: user.id,
        },
      })
      // The first send waits for the onboarding.
      expect(outbox?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())
      expect(posted).toEqual([])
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

    it("gives each contact the sign-up time of the compare to the millisecond: from the hook, the backfill, and the second send", async () => {
      const response = await signUpIn("production")
      const { user: hooked } = (await response.json()) as {
        user: { id: string }
      }
      // The default of the column has microseconds.
      const backfilled = await newUser(false)
      await getSystemDb()
        .update(users)
        .set({ createdAt: sql`'2026-10-01 09:00:00.123987'` })
        .where(eq(users.id, backfilled.id))
      await backfillCrmIntake()

      // Each account goes as not verified, then as verified, then the compare.
      const future = new Date("2029-01-01T00:00:00.000Z")
      await sendDueCrmRows(target, future)
      await verify(hooked.id)
      await verify(backfilled.id)
      await pass(future)

      const list = posted.findLast((p) => p.url === accountsUrl)?.body
        .accounts as { appUserId: string; signedUpAt: string }[]
      const signedUpAt = (id: string) =>
        list.find((account) => account.appUserId === id)?.signedUpAt
      expect(signedUpAt(backfilled.id)).toBe("2026-10-01T09:00:00.123Z")
      for (const { id } of [hooked, backfilled])
        expect(
          contactsOf(id).map((c) => [c.emailVerified, c.occurredAt]),
        ).toEqual([
          [false, signedUpAt(id)],
          [true, signedUpAt(id)],
        ])
    })

    it("does not throw when the insert fails, and logs no user data", async () => {
      events.length = 0
      // No user has this id, so the foreign key refuses the row.
      await expect(
        recordSignupForCrm({
          id: `user_crm_${suffix}_missing`,
          email: `missing@${emailDomain}`,
          name: personName,
          createdAt: new Date(),
        }),
      ).resolves.toBeUndefined()

      const failure = events.find((e) => e.step === "crm-intake.record")
      expect(failure).toMatchObject({ level: "error", sqlState: "23503" })
      expectNoUserData()
    })
  })

  describe("the sender", () => {
    it("keeps the body of the first try, with its organization, for each later try", async () => {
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
      expect((await row(id))?.attempts).toBe(2)
    })

    it("cuts a long name to 200 characters, and refuses a body over 16 KiB without sending it", async () => {
      events.length = 0
      // 4-byte characters: the cut counts characters, not bytes.
      const longName = "\u{1F600}".repeat(300)
      const signup = await newUser()
      await recordSignupForCrm({
        ...signup,
        name: longName,
        createdAt: new Date(),
      })
      const [recorded] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, signup.id))
      expect(recorded?.payload).toMatchObject({
        name: "\u{1F600}".repeat(200),
      })

      const { id, user } = await dueRow()
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({
          payload: {
            email: user.email,
            name: "x".repeat(16 * 1024),
            occurredAt: "2026-11-25T10:00:00.000Z",
            externalId: user.id,
          },
        })
        .where(eq(crmIntakeOutbox.id, id))
      const now = new Date()
      await sendDueCrmRows(target, now)
      expect(await row(id)).toMatchObject({
        failedAt: now,
        lastStatus: "too_large",
      })
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
      expectNoUserData()
    })

    it("sends a due row with the Access token and the user's organization, then clears its payload", async () => {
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
        occurredAt: "2026-11-25T10:00:00.000Z",
        externalId: user.id,
        emailVerified: true,
        company: "Analytical Engines",
      })
      expect(await row(id)).toMatchObject({
        sentAt: now,
        lastStatus: "202",
        payload: null,
        attempts: 1,
      })
      expectNoUserData()

      // A sent row is not sent again.
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 86_400_000))
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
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
      ["a network error", () => HttpResponse.error(), "network"],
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
          outboxId: id,
          status: "400",
        }),
      )
      expectNoUserData()

      // A refused row is not sent again.
      posted.length = 0
      await sendDueCrmRows(target, new Date(now.getTime() + 86_400_000))
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
    })

    it("sends an unverified sign-up with no name and no company, and sends it again in full once the user verifies", async () => {
      const { id, user } = await dueRow({}, false)
      await addOrganization("Unproven Ltd", { [user.id]: "member" })
      const now = new Date()
      await sendDueCrmRows(target, now)
      expect(contactsOf(user.id)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          occurredAt: "2026-11-25T10:00:00.000Z",
          externalId: user.id,
          emailVerified: false,
        },
      ])
      expect(await row(id)).toMatchObject({ sentAt: now, payload: null })

      // Nothing more goes out while the user stays unverified.
      const days = (n: number) => new Date(now.getTime() + n * 86_400_000)
      await sendDueCrmRows(target, days(3))
      expect(contactsOf(user.id)).toHaveLength(1)

      await verify(user.id)
      await sendDueCrmRows(target, days(4))
      await sendDueCrmRows(target, days(5))
      expect(contactsOf(user.id).slice(1)).toEqual([
        {
          source: "app-signup",
          email: user.email,
          name: personName,
          occurredAt: "2026-11-25T10:00:00.000Z",
          externalId: user.id,
          emailVerified: true,
          company: "Unproven Ltd",
        },
      ])
      // The outbox keeps no copy of the email or the name after that.
      const rows = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, user.id))
      expect(rows.map((r) => [r.sentAt === null, r.payload])).toEqual([
        [false, null],
        [false, null],
      ])
      expectNoUserData()
    })

    it("sends one verified contact when the user verifies between a failed try and the next one", async () => {
      reply = () => new Response(null, { status: 503 })
      const { user } = await dueRow({}, false)
      const now = new Date()
      await sendDueCrmRows(target, now)
      await verify(user.id)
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
      await verify(user.id)
      reply = () => new Response(null, { status: 503 })
      await sendDueCrmRows(target, new Date(now.getTime() + 21 * 86_400_000))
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

    it("sends the address that the account has at the send, and its state, when an operator changes them between two tries", async () => {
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
      await verify(user.id)
      await sendDueCrmRows(target, later)

      const sent = {
        source: "app-signup",
        occurredAt: "2026-11-25T10:00:00.000Z",
        externalId: user.id,
      }
      const proven = { name: personName, company: "Proven Ltd" }
      expect(contactsOf(user.id)).toEqual([
        { ...sent, ...proven, email: user.email, emailVerified: true },
        { ...sent, email, emailVerified: false },
        { ...sent, ...proven, email, emailVerified: true },
      ])
    })
  })

  describe("the daily compare", () => {
    const now = new Date("2030-01-01T00:00:00.000Z")
    const later = (minutes: number) =>
      new Date(now.getTime() + minutes * 60_000)
    const compares = () => posted.filter((p) => p.url === accountsUrl)
    // Production has one compare row, with this id, so a test uses the same.
    const isCompare = eq(crmIntakeOutbox.id, "crmo_accounts_compare")
    const removeCompare = () =>
      getSystemDb().delete(crmIntakeOutbox).where(isCompare)

    // No due row of an earlier test waits, and no worker has started yet.
    beforeEach(async () => {
      inProduction()
      await sendDueCrmRows(target, now)
      await removeCompare()
      posted.length = 0
      events.length = 0
    })
    afterAll(removeCompare)

    it("posts the id, the state and the times of every account, and nothing else", async () => {
      const signedUpAt = new Date("2026-10-01T09:00:00.000Z")
      const queriedAt = new Date("2026-10-02T09:00:00.000Z")
      const active = await newUser()
      const unverified = await newUser(false)
      await getSystemDb()
        .update(users)
        .set({ createdAt: signedUpAt })
        .where(inArray(users.id, [active.id, unverified.id]))
      // An account of this minute is in the list too.
      const fresh = await newUser(false)
      await getSystemDb()
        .insert(crmIntakeOutbox)
        .values({
          id: `crmo_${suffix}_compared`,
          source: "first-mcp-query",
          userId: active.id,
          occurredAt: queriedAt,
          sentAt: now,
        })
      await pass(now)

      expect(compares()).toHaveLength(1)
      const [compare] = compares()
      expect(compare?.headers.get("cf-access-client-id")).toBe("test-client-id")
      expect(Object.keys(compare?.body ?? {})).toEqual(["accounts"])
      const accounts = compare?.body.accounts as { appUserId: string }[]
      const account = (id: string) =>
        accounts.filter(({ appUserId }) => appUserId === id)
      expect(account(active.id)).toEqual([
        {
          appUserId: active.id,
          emailVerified: true,
          signedUpAt: "2026-10-01T09:00:00.000Z",
          milestones: { "first-mcp-query": "2026-10-02T09:00:00.000Z" },
        },
      ])
      expect(account(unverified.id)).toEqual([
        {
          appUserId: unverified.id,
          emailVerified: false,
          signedUpAt: "2026-10-01T09:00:00.000Z",
          milestones: {},
        },
      ])
      expect(account(fresh.id)).toHaveLength(1)
      expect(JSON.stringify(compare?.body)).not.toContain(emailDomain)
      expect(JSON.stringify(compare?.body)).not.toContain(personName)
    })

    it("is one row and one post a day, also when two worker tasks start together, and is no contact and no milestone", async () => {
      await Promise.all([
        sendDueCompare(target, now),
        sendDueCompare(target, now),
      ])
      expect(compares()).toHaveLength(1)
      await pass(later(24 * 60 - 1))
      expect(compares()).toHaveLength(1)

      // The sends of the contacts and the milestones leave a due compare.
      const [before] = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(isCompare)
      expect(await sendDueCrmRows(target, later(24 * 60))).toEqual({
        sent: 0,
        retried: 0,
        refused: 0,
      })
      expect(
        await getSystemDb().select().from(crmIntakeOutbox).where(isCompare),
      ).toEqual([before])

      await pass(later(24 * 60))
      expect(compares()).toHaveLength(2)
    })

    it("is posted once when the sends before it take longer than a claim", async () => {
      vi.stubEnv("CRM_INTAKE_ACCESS_CLIENT_ID", target.clientId)
      vi.stubEnv("CRM_INTAKE_ACCESS_CLIENT_SECRET", target.clientSecret)
      // The start of the worker then finds no user to backfill.
      await backfillCrmIntake()
      await sendDueCrmRows(target, now)
      vi.useFakeTimers({ toFake: ["Date", "setInterval"], now })
      try {
        await dueRow({ nextAttemptAt: now })
        let secondTask: Promise<void> | undefined
        reply = async () => {
          if (compares().length === 0) vi.setSystemTime(later(3))
          else if (!secondTask) {
            // Another task looks for a due compare while this one is posted.
            secondTask = sendDueCompare(target)
            await secondTask
          }
          return new Response(null, { status: 202 })
        }
        startCrmIntakeSender()
        await expect
          .poll(async () => {
            const [compare] = await getSystemDb()
              .select()
              .from(crmIntakeOutbox)
              .where(isCompare)
            return compare?.lastStatus
          })
          .toBe("202")
        expect(compares()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([503, 400, 404])(
      "logs a failed post (%i), tries it again, and then waits a day",
      async (status) => {
        reply = () => new Response(null, { status })
        await pass(now)
        expect(events).toContainEqual(
          expect.objectContaining({
            level: "error",
            message: COMPARE_FAILED_MESSAGE,
            status: String(status),
          }),
        )
        expect(
          events.filter((e) =>
            [REFUSED_ALERT_MESSAGE, STALE_ALERT_MESSAGE].includes(
              String(e.message),
            ),
          ),
        ).toEqual([])

        reply = () => new Response(null, { status: 202 })
        await pass(later(1))
        expect(compares()).toHaveLength(2)
        await pass(later(2))
        expect(compares()).toHaveLength(2)
        await pass(later(24 * 60 + 1))
        expect(compares()).toHaveLength(3)
      },
    )

    it("waits for a contact that is not sent for 1 hour at most, and a later try does not wait again", async () => {
      await pass(now)
      const day = 24 * 60
      await dueRow({ attempts: 10, nextAttemptAt: later(2 * day) })
      posted.length = 0
      reply = () => new Response(null, { status: 503 })
      await pass(later(day))
      await pass(later(day + 59))
      expect(compares()).toHaveLength(0)
      await pass(later(day + 60))
      expect(compares()).toHaveLength(1)
      await pass(later(day + 61))
      expect(compares()).toHaveLength(2)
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
      expect(signup?.payload).toMatchObject({
        email: org.owner.email,
        externalId: org.owner.id,
      })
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
