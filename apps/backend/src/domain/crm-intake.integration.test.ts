import { and, desc, eq, inArray, like } from "drizzle-orm"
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
import { userClassifications } from "../db/schema/account_classifications.js"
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
import { changeAccountLink } from "./account-links.js"
import {
  backfillCrmIntake,
  recordOrgMilestone,
  recordSignupForCrm,
  recordUserMilestone,
  recordWaitlistForCrm,
  REFUSED_ALERT_MESSAGE,
  STALE_ALERT_MESSAGE,
  sendCrmAccountLinks,
  sendCrmClassifications,
  sendDueCrmRows,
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

type Posted = { headers: Headers; body: Record<string, unknown> }
const posted: Posted[] = []
let reply: () => Response = () => new Response(null, { status: 202 })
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
/** An organization with an owner and a plain member, each a new user. */
async function newOrganization() {
  const owner = await newUser()
  const member = await newUser()
  const id = `org_crm_${suffix}_${userCount}`
  orgIds.push(id)
  await getSystemDb()
    .insert(organizations)
    .values({
      id,
      name: "Milestone Org",
      slug: `crm-${suffix}-${userCount}`,
      createdAt: new Date(),
    })
  await getSystemDb()
    .insert(members)
    .values([
      {
        id: `mbr_crm_${suffix}_${userCount}_owner`,
        organizationId: id,
        userId: owner.id,
        role: "owner",
        createdAt: new Date(),
      },
      {
        id: `mbr_crm_${suffix}_${userCount}_member`,
        organizationId: id,
        userId: member.id,
        role: "member",
        createdAt: new Date(),
      },
    ])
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
        .where(eq(users.email, `customer-${suffix}@external.fixture`))
      await getSystemDb()
        .delete(users)
        .where(like(users.email, `%@${emailDomain}`))
    } finally {
      await closeDb()
    }
  })

  it("sends only linked, verified sign-ups, once across workers, and retries the current classification", async () => {
    const now = new Date()
    const sent = { sentAt: now, payload: null }
    const { id, user } = await dueRow(sent)
    const ordinary = await dueRow(sent)
    const unverified = await dueRow(sent, false)
    const pending = await dueRow({
      nextAttemptAt: new Date(now.getTime() + 86400000),
    })
    const classification = () =>
      posted
        .filter((p) => p.body.event === "account-classification")
        .map((p) => p.body)
    const db = getSystemDb()
    // The CRM can have a hand-set flag on an ordinary customer. Leave it
    // alone until the operator explicitly changes the reporting class.
    await db
      .update(users)
      .set({ email: `customer-${suffix}@external.fixture` })
      .where(eq(users.id, ordinary.user.id))
    // Two workers see the same verified test user and the same ordinary customer.
    await Promise.all([
      sendCrmClassifications(target, now),
      sendCrmClassifications(target, now),
    ])
    const event = {
      event: "account-classification",
      appUserId: user.id,
      internal: true,
    }
    expect(classification()).toEqual([event])
    expect(await row(id)).toMatchObject({
      ...sent,
      crmInternal: true,
      classificationDueAt: null,
    })
    expect(await row(ordinary.id)).toMatchObject({
      crmInternal: null,
      classificationDueAt: null,
    })
    expect(await row(unverified.id)).toMatchObject({ crmInternal: null })
    await sendCrmClassifications(target, now)
    expect(classification()).toHaveLength(1)
    await db
      .insert(userClassifications)
      .values({ userId: user.id, override: "customer" })
    reply = () => new Response(null, { status: 503 })
    await sendCrmClassifications(target, now)
    expect(classification().at(-1)).toEqual({ ...event, internal: false })
    expect(await row(id)).toMatchObject({
      ...sent,
      crmInternal: true,
      failedAt: null,
    })
    await db
      .delete(userClassifications)
      .where(eq(userClassifications.userId, user.id))
    reply = () => new Response(null, { status: 202 })
    await sendCrmClassifications(target, now)
    expect(classification()).toHaveLength(2)
    await sendCrmClassifications(target, new Date(now.getTime() + 3600000))
    expect(classification()).toEqual([
      event,
      { ...event, internal: false },
      event,
    ])
    expect(await row(id)).toMatchObject({
      ...sent,
      crmInternal: true,
      classificationDueAt: null,
    })
    await db
      .insert(userClassifications)
      .values({ userId: user.id, override: "customer" })
    await sendCrmClassifications(target, new Date(now.getTime() + 3660000))
    expect(await row(id)).toMatchObject({ crmInternal: false })
    await db
      .insert(userClassifications)
      .values({ userId: ordinary.user.id, override: "internal" })
    await sendCrmClassifications(target, now)
    expect(classification().at(-1)).toEqual({
      ...event,
      appUserId: ordinary.user.id,
    })
    await db
      .delete(userClassifications)
      .where(eq(userClassifications.userId, ordinary.user.id))
    await sendCrmClassifications(target, now)
    expect(classification().at(-1)).toEqual({
      ...event,
      appUserId: ordinary.user.id,
      internal: false,
    })
    expectNoUserData()
    await db
      .delete(users)
      .where(
        inArray(users.id, [
          pending.user.id,
          unverified.user.id,
          user.id,
          ordinary.user.id,
        ]),
      )
  })

  it("sends a new classification ahead of a full batch of due retries, oldest retry first", async () => {
    const now = new Date()
    const older = new Date(now.getTime() - 86400000)
    const retries = []
    for (const n of [1, 4, 3, 2])
      retries.push(
        await dueRow({
          sentAt: older,
          payload: null,
          classificationDueAt: new Date(now.getTime() - n * 60000),
        }),
      )
    const fresh = await dueRow({ sentAt: now, payload: null })
    try {
      reply = () => new Response(null, { status: 409 })
      await sendCrmClassifications(target, now)
      expect(posted.map((p) => p.body.appUserId)).toEqual(
        [fresh, retries[1], retries[2], retries[3]].map((r) => r?.user.id),
      )
      await sendCrmClassifications(target, now)
      expect(posted.at(-1)?.body.appUserId).toBe(retries[0]?.user.id)
    } finally {
      await getSystemDb()
        .delete(users)
        .where(
          inArray(
            users.id,
            [fresh, ...retries].map((r) => r.user.id),
          ),
        )
    }
  })

  it("sends the whole account group to each account, apart from other work, and converges after a change, an unlink and a delete", async () => {
    const now = new Date()
    const sent = { sentAt: now, payload: null }
    const ids = [] as string[]
    const people = []
    for (let i = 0; i < 4; i++) {
      const person = await dueRow(sent)
      ids.push(person.user.id)
      people.push(person)
    }
    const [primary, b, c, d] = ids as [string, string, string, string]
    const rowOf = (userId: string) =>
      people.find((p) => p.user.id === userId)?.id ?? ""
    // A milestone that the intake cannot take now does not hold the links.
    await getSystemDb()
      .insert(crmIntakeOutbox)
      .values({
        id: `crmo_${suffix}_links_milestone`,
        source: "mcp-connected",
        userId: primary,
        occurredAt: now,
        nextAttemptAt: new Date(now.getTime() + 86400000),
      })
    const linkEvents = () =>
      posted.filter((p) => p.body.event === "account-links").map((p) => p.body)
    const sorted = (...userIds: string[]) =>
      [...userIds].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    const group = (appUserId: string, accountIds: string[]) => ({
      event: "account-links",
      appUserId,
      accountIds,
    })
    const byUser = (events: Record<string, unknown>[]) =>
      [...events].sort((x, y) =>
        String(x.appUserId) < String(y.appUserId) ? -1 : 1,
      )
    const link = (operation: "link" | "unlink", userId: string) =>
      changeAccountLink({ operation, primaryUserId: primary, userId })
    try {
      // An account that was never in a group has nothing to send.
      await sendCrmAccountLinks(target, now)
      expect(linkEvents()).toEqual([])

      await link("link", c)
      await link("link", b)
      // Two workers send each account once.
      await Promise.all([
        sendCrmAccountLinks(target, now),
        sendCrmAccountLinks(target, now),
      ])
      const all = [primary, ...sorted(b, c)]
      expect(byUser(linkEvents())).toEqual(
        byUser([primary, b, c].map((id) => group(id, all))),
      )
      expect(await row(rowOf(b))).toMatchObject({
        crmAccountIds: all,
        accountLinksDueAt: null,
      })
      posted.length = 0
      await sendCrmAccountLinks(target, now)
      expect(linkEvents()).toEqual([])

      // The CRM has no single person for d yet (409), then is down (503):
      // a 409 goes on to the next account, a 503 stops the pass.
      reply = () => new Response(null, { status: 409 })
      await link("link", d)
      await sendCrmAccountLinks(target, now)
      expect(linkEvents()).toHaveLength(4)
      posted.length = 0
      const later = new Date(now.getTime() + 3600000)
      reply = () => new Response(null, { status: 503 })
      await sendCrmAccountLinks(target, later)
      expect(linkEvents()).toHaveLength(1)
      // No retry before its time.
      await sendCrmAccountLinks(target, now)
      expect(linkEvents()).toHaveLength(1)
      posted.length = 0
      reply = () => new Response(null, { status: 202 })
      await sendCrmAccountLinks(target, new Date(later.getTime() + 3600000))
      const four = [primary, ...sorted(b, c, d)]
      expect(byUser(linkEvents())).toEqual(
        byUser([primary, b, c, d].map((id) => group(id, four))),
      )

      // An unlink while the request of b is in flight: the CRM acknowledges
      // the old group, and the next pass sends the new one.
      posted.length = 0
      server.use(
        http.post(
          eventsUrl,
          async ({ request }) => {
            posted.push({
              headers: request.headers,
              body: (await request.json()) as Record<string, unknown>,
            })
            await link("unlink", d)
            return new Response(null, { status: 202 })
          },
          { once: true },
        ),
      )
      await getSystemDb()
        .update(crmIntakeOutbox)
        .set({ crmAccountIds: null })
        .where(eq(crmIntakeOutbox.id, rowOf(b)))
      await sendCrmAccountLinks(target, new Date(later.getTime() + 7200000))
      const three = [primary, ...sorted(b, c)]
      expect(linkEvents()[0]).toEqual(group(b, four))
      expect(byUser(linkEvents().slice(1))).toEqual(
        byUser([
          group(primary, three),
          group(b, three),
          group(c, three),
          group(d, []),
        ]),
      )
      expect(await row(rowOf(d))).toMatchObject({ crmAccountIds: null })

      // A deleted secondary: the others get the smaller group. A deleted
      // primary: each account that stays gets an empty group, also when its
      // email is not verified now.
      posted.length = 0
      await getSystemDb().delete(users).where(eq(users.id, b))
      await sendCrmAccountLinks(target, now)
      expect(byUser(linkEvents())).toEqual(
        byUser([primary, c].map((id) => group(id, [primary, c]))),
      )
      posted.length = 0
      await getSystemDb()
        .update(users)
        .set({ emailVerified: false })
        .where(eq(users.id, c))
      await getSystemDb().delete(users).where(eq(users.id, primary))
      await sendCrmAccountLinks(target, now)
      expect(linkEvents()).toEqual([group(c, [])])
      expect(await row(rowOf(c))).toMatchObject({
        crmAccountIds: null,
        accountLinksDueAt: null,
      })
      // The milestone still waits, and the link sync sent no other event.
      expect(posted.every((p) => p.body.event === "account-links")).toBe(true)
      expectNoUserData()
    } finally {
      await getSystemDb().delete(users).where(inArray(users.id, ids))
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
      const orgId = `org_crm_${suffix}_rename`
      await getSystemDb()
        .insert(organizations)
        .values({
          id: orgId,
          name: "First Name Ltd",
          slug: `crm-${suffix}-rename`,
          createdAt: new Date(),
        })
      await getSystemDb()
        .insert(members)
        .values({
          id: `mbr_crm_${suffix}_rename`,
          organizationId: orgId,
          userId: user.id,
          createdAt: new Date(),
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
            email: `${"x".repeat(16 * 1024)}@${emailDomain}`,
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
      const orgId = `org_crm_${suffix}`
      await getSystemDb()
        .insert(organizations)
        .values({
          id: orgId,
          name: "Analytical Engines",
          slug: `crm-${suffix}`,
          createdAt: new Date(),
        })
      await getSystemDb()
        .insert(members)
        .values({
          id: `mbr_crm_${suffix}`,
          organizationId: orgId,
          userId: user.id,
          createdAt: new Date(),
        })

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

    it("waits until the user verifies the email: no send and no alert before", async () => {
      events.length = 0
      const now = new Date()
      const { id, user } = await dueRow(
        { createdAt: new Date(now.getTime() - 25 * 3_600_000) },
        false,
      )
      await sendDueCrmRows(target, now)
      expect(posted.find((p) => p.body.externalId === user.id)).toBeUndefined()
      expect(await row(id)).toMatchObject({ attempts: 0, sentAt: null })
      expect(
        events.find((e) => e.message === STALE_ALERT_MESSAGE),
      ).toBeUndefined()

      await getSystemDb()
        .update(users)
        .set({ emailVerified: true })
        .where(eq(users.id, user.id))
      await sendDueCrmRows(target, now)
      expect(posted.find((p) => p.body.externalId === user.id)).toBeDefined()
      expect((await row(id))?.sentAt).toEqual(now)
    })

    it("alerts when a row is older than 24 hours and not sent", async () => {
      events.length = 0
      const now = new Date()
      await dueRow({
        createdAt: new Date(now.getTime() - 25 * 3_600_000),
        nextAttemptAt: new Date(now.getTime() + 3_600_000),
      })
      await sendDueCrmRows(target, now)
      expect(events).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: STALE_ALERT_MESSAGE,
        }),
      )
      expectNoUserData()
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
      const second = `org_crm_${suffix}_second`
      orgIds.push(second)
      await getSystemDb()
        .insert(organizations)
        .values({
          id: second,
          name: "Second Org",
          slug: `crm-${suffix}-second`,
          createdAt: new Date(),
        })
      await getSystemDb()
        .insert(members)
        .values({
          id: `mbr_crm_${suffix}_second`,
          organizationId: second,
          userId: org.owner.id,
          role: "owner",
          createdAt: new Date(),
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
