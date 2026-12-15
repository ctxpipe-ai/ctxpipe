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

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { getSystemDb } from "../db/client.js"
import { invitations, organizations } from "../db/schema/auth.js"
import { invitationEmailDays } from "../db/schema/invitation_email_days.js"
import { type FakeSmtp, startFakeSmtp } from "../test/fake-smtp.js"
import { getAuth, resetBetterAuthForTests } from "./config.js"

// The daily limit of invitation emails (CTX-2159) through Better Auth's real
// endpoints, Postgres and an SMTP server: what counts is the mail that the
// SMTP server got.

const base = "http://localhost:3000"
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const orgIds: string[] = []
const refusalText =
  "Your organization has reached the limit of 50 invitation emails a day. Try again after midnight UTC."
let smtp: FakeSmtp
let owner: SeededOrg

function post(path: string, body: Record<string, unknown>) {
  return getAuth().handler(
    new Request(`${base}/.auth/api/v1/auth${path}`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        cookie: owner.cookie,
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

function invite(organizationId: string, email: string, resend = false) {
  return post("/organization/invite-member", {
    organizationId,
    email,
    role: "member",
    resend,
  })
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
  expect(await response.json()).toMatchObject({ message: refusalText })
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

  it("counts a resend, and refuses a resend over the limit", async () => {
    const org = await newOrg()
    await sendUpTo(org, 49, "again@example.com")
    expect((await invite(org, "again@example.com", true)).status).toBe(200)
    expect(smtp.mails).toHaveLength(2)
    await expectRefused(await invite(org, "again@example.com", true))
    await expectRefused(await invite(org, "other@example.com"))
    expect(smtp.mails).toHaveLength(2)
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
