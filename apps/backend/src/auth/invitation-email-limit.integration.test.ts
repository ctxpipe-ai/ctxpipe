import { runWithRequestState } from "@better-auth/core/context"
import { eq, inArray } from "drizzle-orm"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { INVITATION_EMAIL_LIMIT_MESSAGE } from "../../../../shared/invitation-email-limit.js"
import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { getSystemDb } from "../db/client.js"
import {
  invitations,
  organizations,
  sessions,
  users,
} from "../db/schema/auth.js"
import { invitationEmailDays } from "../db/schema/invitation_email_days.js"
import { asOwner } from "../test/as-owner.js"
import { type FakeSmtp, startFakeSmtp } from "../test/fake-smtp.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"
import {
  countAtSend,
  countInvitationEmail,
  refuseOverLimit,
} from "./invitation-email-limit.js"

// The daily limit of invitation emails (CTX-2159) through Better Auth's real
// endpoints, Postgres and an SMTP server: what counts is the mail that the
// SMTP server got.

const base = "http://localhost:3000"
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const orgIds: string[] = []
let smtp: FakeSmtp
let owner: SeededOrg
let outsider: SeededOrg | undefined

function post(
  path: string,
  body: Record<string, unknown>,
  cookie = owner.cookie,
) {
  return getAuth().handler(
    new Request(`${base}/.auth/api/v1/auth${path}`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify(body),
    }),
  )
}

async function newOrg(): Promise<string> {
  const response = await post("/organization/create", {
    name: "Limit Org",
    slug: `invite-limit-${suffix}-${orgIds.length}`,
  })
  expect(response.status).toBe(200)
  const { id } = (await response.json()) as { id: string }
  orgIds.push(id)
  return id
}

function invite(
  organizationId: string,
  email: string,
  resend = false,
  cookie = owner.cookie,
) {
  return post(
    "/organization/invite-member",
    { organizationId, email, role: "member", resend },
    cookie,
  )
}

/** The organization already sent `count` emails today, the last of them by the real endpoint. */
async function sendUpTo(organizationId: string, count: number, email: string) {
  await getSystemDb()
    .insert(invitationEmailDays)
    .values({
      organizationId,
      day: new Date().toISOString().slice(0, 10),
      emailCount: count - 1,
    })
  expect((await invite(organizationId, email)).status).toBe(200)
}

async function expectRefused(response: Response) {
  expect(response.status).toBe(429)
  expect(await response.json()).toMatchObject({
    message: INVITATION_EMAIL_LIMIT_MESSAGE,
  })
}

function useDeployment(name: string) {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", name)
  resetBetterAuthForTests()
}

describe("the daily limit of invitation emails (Postgres, SMTP)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    smtp = await startFakeSmtp()
    vi.stubEnv("AUTH_BASE_URL", base)
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    // A preview is hosted too, and its sign-up starts a session at once.
    useDeployment("pr-1")
    owner = await seedOrg()
    vi.stubEnv("EMAIL_FROM_ADDRESS", "noreply@example.com")
    vi.stubEnv("SMTP_CONNECTION_URL", `smtp://127.0.0.1:${smtp.port}`)
  })

  beforeEach(() => {
    useDeployment("production")
    smtp.mails.length = 0
  })

  afterAll(async () => {
    if (orgIds.length > 0)
      await getSystemDb()
        .delete(organizations)
        .where(inArray(organizations.id, orgIds))
    if (outsider) {
      await getSystemDb()
        .delete(organizations)
        .where(eq(organizations.id, outsider.orgId))
      await getSystemDb().delete(users).where(eq(users.id, outsider.userId))
    }
    if (owner) await cleanupSeededOrg(owner)
    vi.unstubAllEnvs()
    resetBetterAuthForTests()
    await smtp.close()
  })

  it("sends 50 emails at the same time, and refuses email 51 without a row or an email", async () => {
    const org = await newOrg()
    const responses = await Promise.all(
      Array.from({ length: 51 }, (_, i) =>
        invite(org, `burst-${i}@example.com`),
      ),
    )
    const refused = responses.filter((response) => response.status !== 200)
    expect(refused).toHaveLength(1)
    await expectRefused(refused[0] as Response)
    expect(smtp.mails).toHaveLength(50)
    expect(
      await getSystemDb().$count(
        invitations,
        eq(invitations.organizationId, org),
      ),
    ).toBe(50)
  })

  it("counts a resend, and refuses a resend over the limit with no change of the invitation", async () => {
    const org = await newOrg()
    await sendUpTo(org, 49, "again@example.com")
    expect((await invite(org, "again@example.com", true)).status).toBe(200)
    expect(smtp.mails).toHaveLength(2)
    const expiry = () =>
      getSystemDb()
        .select({ expiresAt: invitations.expiresAt })
        .from(invitations)
        .where(eq(invitations.organizationId, org))
    const before = await expiry()
    await expectRefused(await invite(org, "again@example.com", true))
    expect(await expiry()).toEqual(before)
    await expectRefused(await invite(org, "other@example.com"))
    expect(smtp.mails).toHaveLength(2)
    // The audit log has one event for each request, also for a refused one.
    expect(
      await asOwner(
        `SELECT outcome FROM public.audit_events WHERE organization_id = '${org}' AND action = 'invitation.send' ORDER BY occurred_at`,
      ),
    ).toEqual(
      ["success", "success", "failure", "failure"].map((outcome) => ({
        outcome,
      })),
    )
  })

  it("records an invitation whose sender signs out while the email goes out", async () => {
    const org = await newOrg()
    useDeployment("pr-1")
    const signedIn = await post("/sign-in/email", {
      email: owner.email,
      password: "integration-seed-password",
    })
    expect(signedIn.status).toBe(200)
    const cookie = signedIn.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; ")
    let signOut: number | undefined
    smtp.beforeConfirm = async () => {
      signOut = (await post("/sign-out", {}, cookie)).status
    }
    const invited = await invite(org, "late@example.com", false, cookie)
    smtp.beforeConfirm = undefined
    expect([invited.status, signOut]).toEqual([200, 200])
    expect(
      await asOwner(
        `SELECT outcome, actor_id FROM public.audit_events WHERE organization_id = '${org}' AND action = 'invitation.send'`,
      ),
    ).toEqual([{ outcome: "success", actor_id: owner.userId }])
  })

  it("counts a resend of a bearer session", async () => {
    const org = await newOrg()
    await sendUpTo(org, 50, "bearer@example.com")
    const [session] = await getSystemDb()
      .select({ token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, owner.userId))
    const response = await getAuth().handler(
      new Request(`${base}/.auth/api/v1/auth/organization/invite-member`, {
        method: "POST",
        headers: {
          origin: base,
          "content-type": "application/json",
          authorization: `Bearer ${session?.token}`,
        },
        body: JSON.stringify({
          organizationId: org,
          email: "bearer@example.com",
          role: "member",
          resend: true,
        }),
      }),
    )
    await expectRefused(response)
  })

  it("counts a resend to the active organization of the session", async () => {
    const org = await newOrg()
    await sendUpTo(org, 50, "active@example.com")
    // The new organization is the active one of the session.
    await expectRefused(
      await post("/organization/invite-member", {
        email: "active@example.com",
        role: "member",
        resend: true,
      }),
    )
    expect(smtp.mails).toHaveLength(1)
  })

  it("has no resend from the Better Auth dashboard", async () => {
    vi.stubEnv("BETTER_AUTH_API_KEY", "dash-test")
    resetBetterAuthForTests()
    const resend = () =>
      post("/dash/organization/resend-invitation", { invitationId: "inv_x" })
    try {
      expect((await resend()).status).toBe(404)
      // The endpoint exists on self-host, and refuses a request with no token.
      useDeployment("")
      expect((await resend()).status).toBe(401)
    } finally {
      vi.stubEnv("BETTER_AUTH_API_KEY", "")
    }
  })

  it("counts once in a request, and again when the day changes before the send", async () => {
    const org = await newOrg()
    const count = async () => {
      const [row] = await getSystemDb()
        .select({
          day: invitationEmailDays.day,
          emailCount: invitationEmailDays.emailCount,
        })
        .from(invitationEmailDays)
        .where(eq(invitationEmailDays.organizationId, org))
      return row
    }
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime("2026-12-15T23:59:59Z")
      await runWithRequestState(new WeakMap(), async () => {
        await countInvitationEmail(org)
        await countInvitationEmail(org)
        expect(await count()).toEqual({ day: "2026-12-15", emailCount: 1 })
        vi.setSystemTime("2026-12-16T00:00:00Z")
        await countInvitationEmail(org)
        expect(await count()).toEqual({ day: "2026-12-16", emailCount: 1 })
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels the invitation of an email that the send refuses, and tells the client", async () => {
    const org = await newOrg()
    await sendUpTo(org, 50, "send@example.com")
    const [invitation] = await getSystemDb()
      .select()
      .from(invitations)
      .where(eq(invitations.organizationId, org))
    if (!invitation) throw new Error("no invitation")
    await runWithRequestState(new WeakMap(), async () => {
      await refuseOverLimit()
      const refused = { status: "TOO_MANY_REQUESTS" }
      await expect(countAtSend(invitation)).rejects.toMatchObject(refused)
      await expect(refuseOverLimit()).rejects.toMatchObject(refused)
    })
    const [after] = await getSystemDb()
      .select({ status: invitations.status })
      .from(invitations)
      .where(eq(invitations.id, invitation.id))
    expect(after).toEqual({ status: "canceled" })
  })

  it("does not change an invitation over the limit when the active organization changes", async () => {
    const full = await newOrg()
    await sendUpTo(full, 50, "switch@example.com")
    const other = await newOrg()
    const rows = () =>
      getSystemDb()
        .select({
          status: invitations.status,
          expiresAt: invitations.expiresAt,
        })
        .from(invitations)
        .where(eq(invitations.organizationId, full))
    const before = await rows()
    for (let i = 0; i < 10; i++)
      await Promise.all([
        post("/organization/invite-member", {
          email: "switch@example.com",
          role: "member",
          resend: true,
        }),
        post("/organization/set-active", {
          organizationId: i % 2 === 0 ? full : other,
        }),
      ])
    expect(await rows()).toEqual(before)
  })

  it("counts one email for a resend without an open invitation", async () => {
    const org = await newOrg()
    await sendUpTo(org, 49, "first@example.com")
    expect((await invite(org, "new@example.com", true)).status).toBe(200)
    expect(smtp.mails).toHaveLength(2)
    await expectRefused(await invite(org, "next@example.com"))
  })

  it("counts no resend of a person who is not in the organization", async () => {
    const org = await newOrg()
    await sendUpTo(org, 49, "member@example.com")
    useDeployment("pr-1")
    vi.stubEnv("SMTP_CONNECTION_URL", "")
    resetBetterAuthForTests()
    outsider = await seedOrg()
    const refused = await invite(org, "x@example.com", true, outsider.cookie)
    expect(refused.status).toBe(401)
    vi.stubEnv("SMTP_CONNECTION_URL", `smtp://127.0.0.1:${smtp.port}`)
    useDeployment("production")
    expect((await invite(org, "last@example.com")).status).toBe(200)

    // The refused request is an event, and not in the log of the organization.
    expect(
      await asOwner(
        `SELECT outcome, organization_id FROM public.audit_events WHERE actor_id = '${outsider.userId}' AND action = 'invitation.send'`,
      ),
    ).toEqual([{ outcome: "failure", organization_id: null }])
  })

  it("counts an invitation that was canceled, and its new one", async () => {
    const org = await newOrg()
    await sendUpTo(org, 49, "canceled@example.com")
    const [pending] = await getSystemDb()
      .select({ id: invitations.id })
      .from(invitations)
      .where(eq(invitations.organizationId, org))
    const canceled = await post("/organization/cancel-invitation", {
      invitationId: pending?.id,
    })
    expect(canceled.status).toBe(200)
    expect((await invite(org, "canceled@example.com")).status).toBe(200)
    await expectRefused(await invite(org, "next@example.com"))
    expect(smtp.mails).toHaveLength(2)
  })

  it("keeps a count for each organization", async () => {
    const full = await newOrg()
    const other = await newOrg()
    await sendUpTo(full, 50, "full@example.com")
    await expectRefused(await invite(full, "more@example.com"))
    expect((await invite(other, "more@example.com")).status).toBe(200)
  })

  it("starts at zero on the next UTC day", async () => {
    const org = await newOrg()
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const midnight = new Date()
      midnight.setUTCHours(24, 0, 0, 0)
      vi.setSystemTime(midnight.getTime() - 1000)
      await sendUpTo(org, 50, "today@example.com")
      await expectRefused(await invite(org, "late@example.com"))
      vi.setSystemTime(midnight)
      expect((await invite(org, "late@example.com")).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
    const [row] = await getSystemDb()
      .select({ emailCount: invitationEmailDays.emailCount })
      .from(invitationEmailDays)
      .where(eq(invitationEmailDays.organizationId, org))
    expect(row).toEqual({ emailCount: 1 })
  })

  it("has no limit on self-host", async () => {
    const org = await newOrg()
    await sendUpTo(org, 50, "hosted@example.com")
    useDeployment("")
    expect((await invite(org, "self-host@example.com")).status).toBe(200)
    expect((await invite(org, "self-host@example.com", true)).status).toBe(200)
    expect(smtp.mails).toHaveLength(3)
  })
})
