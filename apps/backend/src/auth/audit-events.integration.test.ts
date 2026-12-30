import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { auditEvents } from "../db/schema/audit_events.js"
import { passkeys, sessions, users } from "../db/schema/auth.js"
import { generateObjectId } from "../lib/id.js"
import { asOwner } from "../test/as-owner.js"
import { totpCode } from "../test/totp.js"
import { deleteExpiredAuditEvents, recordAuditEvent } from "./audit-events.js"
import { getAuth } from "./config.js"
import { PERSONAL_API_KEY_ORGANIZATIONS_HEADER } from "./personal-api-key-organizations.js"

const base = process.env.AUTH_BASE_URL ?? "http://localhost:3000"
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const PASSWORD = "integration-seed-password"

type Row = typeof auditEvents.$inferSelect

function post(
  path: string,
  body: Record<string, unknown>,
  cookie = "",
  headers: Record<string, string> = {},
) {
  return getAuth().handler(
    new Request(`${base}/.auth/api/v1/auth${path}`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        cookie,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
}

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((part) => part.split(";")[0])
    .join("; ")

describe("the audit log (Postgres)", () => {
  let seed: SeededOrg
  const guest = {
    id: "",
    cookie: "",
    email: `audit-guest-${suffix}@example.com`,
  }
  const expiredOrg = `org_expired${suffix}`

  /** The events of the actor, oldest first, read past row-level security. */
  async function eventsOf(actorId: string, action?: string): Promise<Row[]> {
    const rows = await asOwner<Row>(
      `SELECT id, occurred_at AS "occurredAt", action, outcome, actor_id AS "actorId", organization_id AS "organizationId", target_id AS "targetId", role
       FROM public.audit_events WHERE actor_id = '${actorId}' ORDER BY occurred_at`,
    )
    return rows.filter((row) => !action || row.action === action)
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    // Without a mail transport, a sign-up starts a session at once.
    vi.stubEnv("SMTP_CONNECTION_URL", "")
    seed = await seedOrg()
    const signedUp = await post("/sign-up/email", {
      name: "Guest",
      email: guest.email,
      password: PASSWORD,
    })
    expect(signedUp.status).toBe(200)
    guest.cookie = cookieOf(signedUp)
    guest.id = ((await signedUp.json()) as { user: { id: string } }).user.id
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await asOwner(
      `DELETE FROM public.audit_events WHERE actor_id IN ('${seed?.userId}', '${guest.id}', 'user_${suffix}')`,
    )
    await getSystemDb()
      .delete(users)
      .where(inArray(users.email, [guest.email]))
    if (seed) await cleanupSeededOrg(seed)
  })

  it("keeps a sign-in, a refused password of a known account, and nothing for an unknown one", async () => {
    const before = (await eventsOf(seed.userId, "sign_in")).length
    const signedIn = await post("/sign-in/email", {
      email: seed.email,
      password: PASSWORD,
    })
    expect(signedIn.status).toBe(200)
    // A read with the new session is not a sign-in.
    await getAuth().api.getSession({
      headers: new Headers({ cookie: cookieOf(signedIn) }),
    })
    const unknown = await post("/sign-in/email", {
      email: `nobody-${suffix}@example.com`,
      password: PASSWORD,
    })
    expect(unknown.status).toBe(401)
    const refused = await post("/sign-in/email", {
      email: seed.email.toUpperCase(),
      password: "not-the-password",
    })
    expect(refused.status).toBe(401)

    await vi.waitFor(async () =>
      expect((await eventsOf(seed.userId, "sign_in")).slice(before)).toEqual([
        expect.objectContaining({ outcome: "success", organizationId: null }),
        expect.objectContaining({ outcome: "failure", organizationId: null }),
      ]),
    )
    expect(JSON.stringify(await eventsOf(seed.userId))).not.toContain(
      seed.email,
    )
  })

  it("keeps the invitation, the membership, the role and the removal in the organization", async () => {
    const invited = await post(
      "/organization/invite-member",
      { email: guest.email, role: "member", organizationId: seed.orgId },
      seed.cookie,
    )
    expect(invited.status).toBe(200)
    const invitation = (await invited.json()) as { id: string }
    const accepted = await post(
      "/organization/accept-invitation",
      { invitationId: invitation.id },
      guest.cookie,
    )
    expect(accepted.status).toBe(200)
    const { member } = (await accepted.json()) as { member: { id: string } }

    // A member may not change a role.
    const refused = await post(
      "/organization/update-member-role",
      { memberId: member.id, role: "admin", organizationId: seed.orgId },
      guest.cookie,
    )
    expect(refused.ok).toBe(false)
    const pending = (await (
      await post(
        "/organization/invite-member",
        {
          email: `audit-pending-${suffix}@example.com`,
          role: "member",
          organizationId: seed.orgId,
        },
        seed.cookie,
      )
    ).json()) as { id: string }
    const notCanceled = await post(
      "/organization/cancel-invitation",
      { invitationId: pending.id },
      guest.cookie,
    )
    expect(notCanceled.ok).toBe(false)
    const orgKeyId = (
      await asOwner<{ id: string }>(
        `SELECT id FROM public.apikeys WHERE reference_id = '${seed.orgId}'`,
      )
    )[0]?.id
    const notUpdated = await post(
      "/api-key/update",
      {
        configId: "organization",
        keyId: orgKeyId,
        name: "renamed",
        organizationId: "org_other",
      },
      guest.cookie,
    )
    expect(notUpdated.ok).toBe(false)
    for (const [path, body] of [
      [
        "/organization/update-member-role",
        { memberId: member.id, role: "admin" },
      ],
      ["/organization/remove-member", { memberIdOrEmail: member.id }],
    ] as const) {
      const response = await post(
        path,
        { ...body, organizationId: seed.orgId },
        seed.cookie,
      )
      expect(response.status).toBe(200)
    }
    // The guest is no member now, so the event stays out of the organization.
    await post(
      "/organization/remove-member",
      { memberIdOrEmail: member.id, organizationId: seed.orgId },
      guest.cookie,
    )

    const inOrganization = { organizationId: seed.orgId, outcome: "success" }
    expect(
      (await eventsOf(seed.userId)).filter((e) => /^(inv|mem)/.test(e.action)),
    ).toEqual([
      expect.objectContaining({
        ...inOrganization,
        action: "invitation.send",
        // The id of an invitation gives the email of the invited person.
        targetId: null,
        role: "member",
      }),
      expect.objectContaining({ ...inOrganization, action: "invitation.send" }),
      expect.objectContaining({
        ...inOrganization,
        action: "member.set_role",
        targetId: guest.id,
        role: "admin",
      }),
      expect.objectContaining({
        ...inOrganization,
        action: "member.remove",
        targetId: guest.id,
      }),
    ])
    expect(
      (await eventsOf(guest.id)).filter((e) => e.action !== "sign_in"),
    ).toEqual([
      expect.objectContaining({
        ...inOrganization,
        action: "invitation.accept",
        targetId: null,
      }),
      expect.objectContaining({
        action: "member.set_role",
        outcome: "failure",
        organizationId: seed.orgId,
        targetId: null,
      }),
      expect.objectContaining({
        action: "invitation.cancel",
        outcome: "failure",
        organizationId: seed.orgId,
      }),
      expect.objectContaining({
        action: "api_key.update",
        outcome: "failure",
        organizationId: seed.orgId,
        targetId: null,
      }),
      expect.objectContaining({
        action: "member.remove",
        outcome: "failure",
        organizationId: null,
      }),
    ])
  })

  it("keeps API key changes: an organization key in its organization, a personal key in none", async () => {
    const before = (await eventsOf(seed.userId)).length
    const orgKey = (await (
      await post(
        "/api-key/create",
        {
          configId: "organization",
          name: "audit",
          organizationId: seed.orgId,
        },
        seed.cookie,
      )
    ).json()) as { id: string; key: string }
    const personal = (await (
      await post("/api-key/create", { name: "audit" }, seed.cookie, {
        [PERSONAL_API_KEY_ORGANIZATIONS_HEADER]: seed.orgId,
      })
    ).json()) as { id: string; key: string }
    // Better Auth takes an unknown configuration as a personal key.
    const refused = await post(
      "/api-key/create",
      { configId: "unknown", name: "audit", organizationId: seed.orgId },
      seed.cookie,
    )
    expect(refused.ok).toBe(false)
    const deleted = await post(
      "/api-key/delete",
      { configId: "organization", keyId: orgKey.id },
      seed.cookie,
    )
    expect(deleted.status).toBe(200)

    const events = (await eventsOf(seed.userId)).slice(before)
    expect(events).toEqual([
      expect.objectContaining({
        action: "api_key.create",
        organizationId: seed.orgId,
        targetId: orgKey.id,
      }),
      expect.objectContaining({
        action: "api_key.create",
        organizationId: null,
        targetId: personal.id,
      }),
      expect.objectContaining({
        action: "api_key.create",
        outcome: "failure",
        organizationId: null,
      }),
      expect.objectContaining({
        action: "api_key.delete",
        organizationId: seed.orgId,
        targetId: orgKey.id,
      }),
    ])
    expect(JSON.stringify(events)).not.toContain(orgKey.key)
  })

  it("counts a sign-in only after the second factor, and keeps a wrong code", async () => {
    const before = (await eventsOf(guest.id, "sign_in")).length
    const enabled = (await (
      await post("/two-factor/enable", { password: PASSWORD }, guest.cookie)
    ).json()) as { totpURI: string }
    const confirmed = await post(
      "/two-factor/verify-totp",
      { code: totpCode(enabled.totpURI) },
      guest.cookie,
    )
    expect(confirmed.status).toBe(200)
    // A session that replaces the session of a signed-in user is no sign-in.
    const changed = await post(
      "/change-password",
      {
        currentPassword: PASSWORD,
        newPassword: PASSWORD,
        revokeOtherSessions: true,
      },
      cookieOf(confirmed),
    )
    expect(changed.status).toBe(200)
    expect(await eventsOf(guest.id, "sign_in")).toHaveLength(before)

    const challenge = await post("/sign-in/email", {
      email: guest.email,
      password: PASSWORD,
    })
    expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true })
    expect(await eventsOf(guest.id, "sign_in")).toHaveLength(before)

    const code = totpCode(enabled.totpURI)
    const wrong = await post(
      "/two-factor/verify-totp",
      { code: code === "000000" ? "000001" : "000000" },
      cookieOf(challenge),
    )
    expect(wrong.ok).toBe(false)
    const right = await post(
      "/two-factor/verify-totp",
      { code: totpCode(enabled.totpURI) },
      cookieOf(challenge),
    )
    expect(right.status).toBe(200)
    expect(
      (await eventsOf(guest.id, "sign_in")).slice(before).map((e) => e.outcome),
    ).toEqual(["failure", "success"])
  })

  it("keeps the refusal that ends a challenge with too many wrong codes", async () => {
    const before = (await eventsOf(guest.id, "sign_in")).length
    const challenge = cookieOf(
      await post("/sign-in/email", { email: guest.email, password: PASSWORD }),
    )
    const statuses: number[] = []
    while (statuses.at(-1) !== 400 && statuses.length < 10)
      statuses.push(
        (await post("/two-factor/verify-totp", { code: "wrong!" }, challenge))
          .status,
      )
    expect(statuses.at(-1)).toBe(400)
    const events = (await eventsOf(guest.id, "sign_in")).slice(before)
    expect(events.map((e) => e.outcome)).toEqual(statuses.map(() => "failure"))
    // A signed-in user's own code is checked, not the one of the challenge.
    const other = cookieOf(
      await post("/sign-in/email", { email: guest.email, password: PASSWORD }),
    )
    await post(
      "/two-factor/verify-totp",
      { code: "wrong!" },
      `${seed.cookie}; ${other}`,
    )
    const [session] = await getSystemDb()
      .select({ token: sessions.token })
      .from(sessions)
      .where(eq(sessions.userId, seed.userId))
    await post("/two-factor/verify-totp", { code: "wrong!" }, other, {
      authorization: `Bearer ${session?.token}`,
    })
    // The challenge is gone, so the user is not known any more.
    await post("/two-factor/verify-totp", { code: "wrong!" }, challenge)
    expect(await eventsOf(guest.id, "sign_in")).toHaveLength(
      before + events.length,
    )
  })

  it("keeps a refused passkey of a known account", async () => {
    const before = (await eventsOf(seed.userId, "sign_in")).length
    const credentialID = `audit-credential-${suffix}`
    await getSystemDb()
      .insert(passkeys)
      .values({
        id: generateObjectId("pass"),
        publicKey: "not-a-key",
        userId: seed.userId,
        credentialID,
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      })
    for (const id of [credentialID, `unknown-${suffix}`]) {
      const refused = await post("/passkey/verify-authentication", {
        response: { id },
      })
      expect(refused.ok).toBe(false)
    }
    expect(
      (await eventsOf(seed.userId, "sign_in"))
        .slice(before)
        .map((e) => e.outcome),
    ).toEqual(["failure"])
  })

  it("keeps one refused sign-in of a banned user", async () => {
    const before = (await eventsOf(guest.id, "sign_in")).length
    await getSystemDb()
      .update(users)
      .set({ banned: true })
      .where(eq(users.id, guest.id))
    const refused = await post("/sign-in/email", {
      email: guest.email,
      password: PASSWORD,
    })
    expect(refused.status).toBe(403)
    expect(
      (await eventsOf(guest.id, "sign_in")).slice(before).map((e) => e.outcome),
    ).toEqual(["failure"])
  })

  it("lets the app add an event, not read, change or backdate one, and deletes only expired events", async () => {
    const other = generateObjectId("org")
    const actorId = `user_${suffix}`
    await recordAuditEvent({
      action: "organization.create",
      failed: false,
      actorId,
      organizationId: other,
      targetId: other,
    })
    await asOwner(
      `INSERT INTO public.audit_events (id, occurred_at, action, outcome, actor_id, organization_id) VALUES
        ('aud_old${suffix}', now() - interval '401 days', 'sign_in', 'success', '${actorId}', '${expiredOrg}'),
        ('aud_kept${suffix}', now() - interval '399 days', 'sign_in', 'success', '${actorId}', '${expiredOrg}')`,
    )
    // The role of the running app, also when the test connects as the owner.
    const asApp = <T>(
      orgId: string,
      work: Parameters<typeof withOrgDbContext<T>>[1],
    ) =>
      withOrgDbContext(orgId, async (db) => {
        await db.execute("SET LOCAL ROLE ctxpipe_app")
        return work(db)
      })

    expect(await asApp(other, (db) => db.select().from(auditEvents))).toEqual(
      [],
    )
    await expect(
      asApp(other, (db) =>
        db.insert(auditEvents).values({
          id: generateObjectId("aud"),
          occurredAt: new Date(Date.now() - 86_400_000),
          action: "sign_in",
          outcome: "success",
          actorId,
        }),
      ),
    ).rejects.toThrow()

    await asApp(other, async (db) => {
      await db.update(auditEvents).set({ outcome: "failure" })
      await db.delete(auditEvents).where(eq(auditEvents.organizationId, other))
    })
    await deleteExpiredAuditEvents()

    expect(
      (await eventsOf(actorId)).map(({ action, outcome }) => ({
        action,
        outcome,
      })),
    ).toEqual(
      expect.arrayContaining([
        { action: "organization.create", outcome: "success" },
        { action: "sign_in", outcome: "success" },
      ]),
    )
    expect(await eventsOf(actorId)).toHaveLength(2)
  })

  it("keeps the create and the delete of an organization after it is gone", async () => {
    const slug = `audit-${suffix}`
    const create = () =>
      post(
        "/organization/create",
        { name: "Audit", slug, organizationId: seed.orgId },
        seed.cookie,
      )
    const created = (await (await create()).json()) as { id: string }
    // The slug is taken. The request names an organization that it cannot act on.
    expect((await create()).ok).toBe(false)
    const deleted = await post(
      "/organization/delete",
      { organizationId: created.id },
      seed.cookie,
    )
    expect(deleted.status).toBe(200)

    const events = await eventsOf(seed.userId)
    const ofCreated = { organizationId: created.id, targetId: created.id }
    expect(
      events.filter((e) => e.action.startsWith("organization.")).slice(-3),
    ).toEqual([
      expect.objectContaining({ action: "organization.create", ...ofCreated }),
      expect.objectContaining({
        action: "organization.create",
        outcome: "failure",
        organizationId: null,
      }),
      expect.objectContaining({ action: "organization.delete", ...ofCreated }),
    ])
  })
})
