import { randomUUID } from "node:crypto"

import { and, eq, inArray, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { OpenWorkflow, type Worker } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { recordSpans } from "../../../test/spans.js"
import { getSystemDb } from "../../db/client.js"
import { ownerUrlForMigrate } from "../../db/owner-migrate-url.js"
import { CONSOLE_ROLE_NAME } from "../../db/provision-console-role.js"
import {
  organizationClassifications,
  userClassifications,
} from "../../db/schema/account_classifications.js"
import { accountLinks } from "../../db/schema/account_links.js"
import {
  accounts,
  apikeys,
  invitations,
  members,
  organizations,
  sessions,
  users,
} from "../../db/schema/auth.js"
import { crmIntakeOutbox } from "../../db/schema/crm_intake_outbox.js"
import { earlyAccessInviteRedemptions } from "../../db/schema/early_access_invite_redemptions.js"
import { orgApiKeyCreators } from "../../db/schema/org_api_key_creators.js"
import { changeAccountLink } from "../../domain/account-links.js"
import { organizationExists } from "../../domain/organization-admin.js"
import { deleteFencedUser, fenceUserDeletion } from "../../domain/user-admin.js"
import { generateObjectId } from "../../lib/id.js"
import {
  classifyAccounts,
  createBenchmarkOrganization,
} from "../../models/account-classifications.js"
import { isBillingFeatureOn, setOrgFeature } from "../../models/org-features.js"
import { applyLogContract } from "../../observability/logContract.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"
import * as admin from "./admin.js"

/*
 * The operator console's path: it connects as `ctxpipe_console` and enqueues
 * an `admin.*` run by name with OpenWorkflow alone (no ctxpipe code), and the
 * worker runs it as the app role. The test connects as the owner and takes
 * the console role, so the row-level security of that role applies.
 */

// Use the production attribution context for the audit drain.
recordSpans()
const namespaceId = openWorkflowNamespaceId()
let seed: SeededOrg
let consoleSql: postgres.Sql
let consoleBackend: BackendPostgres
let consoleClient: OpenWorkflow
let workerBackend: BackendPostgres
let worker: Worker
/** A second user: an admin member of the seeded organization. */
let otherUserId = ""
let otherMemberId = ""
let ownerMemberId = ""

const request = (params: Record<string, unknown>) => ({
  requestId: randomUUID(),
  requestedBy: { kind: "operator", email: "operator@example.com" },
  approvedBy: "approver@example.com",
  params,
})

/** An enabled organization API key of the seeded organization. */
async function insertOrgKey(): Promise<string> {
  const keyId = generateObjectId("key")
  await getSystemDb().insert(apikeys).values({
    id: keyId,
    configId: "organization",
    referenceId: seed.orgId,
    key: randomUUID(),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  return keyId
}

const keyEnabled = async (keyId: string) =>
  (
    await getSystemDb()
      .select({ enabled: apikeys.enabled })
      .from(apikeys)
      .where(eq(apikeys.id, keyId))
  )[0]?.enabled

/** An organization with these members. */
async function insertOrganization(
  memberRoles: Array<[userId: string, role: string]>,
): Promise<string> {
  const db = getSystemDb()
  const organizationId = generateObjectId("org")
  await db.insert(organizations).values({
    id: organizationId,
    name: "Test organization",
    slug: `test-${organizationId.slice(-8).toLowerCase()}`,
    createdAt: new Date(),
  })
  for (const [userId, role] of memberRoles)
    await db.insert(members).values({
      id: generateObjectId("mbr"),
      organizationId,
      userId,
      role,
      createdAt: new Date(),
    })
  return organizationId
}

/** Enqueue as the console does, and wait for the worker. */
async function runAsConsole(name: string, input: Record<string, unknown>) {
  const handle = await consoleClient.runWorkflow({ name }, input, {
    idempotencyKey: String(input.requestId),
  })
  return handle.result()
}

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required")
  seed = await seedOrg()
  consoleSql = postgres(ownerUrlForMigrate(databaseUrl), {
    max: 2,
    onnotice: () => undefined,
    connection: { role: CONSOLE_ROLE_NAME },
  })
  consoleBackend = BackendPostgres.fromPool(consoleSql as never, {
    namespaceId,
  })
  consoleClient = new OpenWorkflow({ backend: consoleBackend })

  workerBackend = await connectOpenWorkflowBackend(databaseUrl, namespaceId)
  const runner = new OpenWorkflow({ backend: workerBackend })
  for (const workflow of Object.values(admin))
    runner.implementWorkflow(workflow.spec as never, workflow.fn as never)
  worker = runner.newWorker({ concurrency: 2 })
  await worker.start()

  const db = getSystemDb()
  otherUserId = generateObjectId("user")
  await db.insert(users).values({
    id: otherUserId,
    name: "Other member",
    email: `other-${randomUUID()}@example.com`,
  })
  otherMemberId = generateObjectId("mbr")
  await db.insert(members).values({
    id: otherMemberId,
    organizationId: seed.orgId,
    userId: otherUserId,
    role: "admin",
    createdAt: new Date(),
  })
  const [owner] = await db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.userId, seed.userId))
  if (!owner) throw new Error("the seeded user is not a member")
  ownerMemberId = owner.id
})

afterAll(async () => {
  await worker?.stop()
  await workerBackend?.stop()
  await consoleSql?.end()
  await getSystemDb().delete(users).where(eq(users.id, otherUserId))
  if (seed) await cleanupSeededOrg(seed)
})

describe("the console role on workflow_runs", () => {
  it("enqueues an admin run by name once per request id", async () => {
    const input = request({ userId: otherUserId })
    const first = await consoleClient.runWorkflow(
      { name: "admin.revoke-sessions" },
      input,
      { idempotencyKey: input.requestId },
    )
    const again = await consoleClient.runWorkflow(
      { name: "admin.revoke-sessions" },
      input,
      { idempotencyKey: input.requestId },
    )
    expect(again.workflowRun.id).toBe(first.workflowRun.id)
    expect(await first.result()).toEqual({
      ok: true,
      userId: otherUserId,
      revokedSessions: 0,
    })
  })

  it("may not insert another run, nor see, change or delete one", async () => {
    await expect(
      consoleClient.runWorkflow({ name: "repository-deletion" }, {}),
    ).rejects.toThrow(/row-level security/)

    const app = new OpenWorkflow({ backend: workerBackend })
    const other = await app.runWorkflow(
      { name: `console-test-other-${randomUUID()}` },
      {},
    )
    try {
      const visible = await consoleSql<{ id: string }[]>`
        select id from openworkflow.workflow_runs where namespace_id = ${namespaceId}`
      expect(visible.map((row) => row.id)).not.toContain(other.workflowRun.id)
      expect(
        await consoleBackend.getWorkflowRun({
          workflowRunId: other.workflowRun.id,
        }),
      ).toBeNull()
    } finally {
      await app.cancelWorkflowRun(other.workflowRun.id)
    }

    for (const statement of [
      consoleSql`update openworkflow.workflow_runs set status = 'canceled'`,
      consoleSql`delete from openworkflow.workflow_runs`,
      consoleSql`select 1 from openworkflow.step_attempts limit 1`,
      consoleSql`select 1 from openworkflow.workflow_signals limit 1`,
    ])
      await expect(statement).rejects.toThrow(/permission denied/)
  })

  it("may insert only a new pending run", async () => {
    await expect(consoleSql`
      insert into openworkflow.workflow_runs
        (namespace_id, id, workflow_name, status, config, context, input, attempts, available_at, created_at, updated_at)
      values (${namespaceId}, ${randomUUID()}, 'admin.ban-user', 'completed', '{}', '{}', '{}', 0, now(), now(), now())`).rejects.toThrow(
      /row-level security/,
    )
  })

  it("reads the auth tables only through the views, which hold no secret", async () => {
    const columns = await consoleSql<
      { table_name: string; column_name: string }[]
    >`
      select table_name, column_name from information_schema.columns
      where table_schema = 'console_read' order by table_name, ordinal_position`
    const byView: Record<string, string[]> = {}
    for (const { table_name, column_name } of columns)
      (byView[table_name] ??= []).push(column_name)
    expect(byView).toEqual({
      account_links: ["primary_user_id", "user_id", "linked_at"],
      audit_events: [
        "id",
        "occurred_at",
        "action",
        "outcome",
        "actor_id",
        "organization_id",
        "target_id",
        "role",
      ],
      invitations: [
        "id",
        "organization_id",
        "email",
        "role",
        "status",
        "expires_at",
        "inviter_id",
        "created_at",
      ],
      members: ["id", "organization_id", "user_id", "role", "created_at"],
      milestones: ["user_id", "milestone", "occurred_at"],
      organization_model_costs: [
        "organization_id",
        "hour",
        "stage",
        "cost_usd",
      ],
      organization_plans: [
        "organization_id",
        "name",
        "source_limit",
        "state",
        "as_of",
      ],
      organizations: [
        "id",
        "name",
        "slug",
        "created_at",
        "classification",
        "classification_override",
      ],
      sessions: [
        "id",
        "user_id",
        "active_organization_id",
        "ip_address",
        "user_agent",
        "created_at",
        "expires_at",
      ],
      user_places: [
        "user_id",
        "signed_in_at",
        "country",
        "city",
        "latitude",
        "longitude",
        "place_recorded_at",
      ],
      users: [
        "id",
        "name",
        "email",
        "email_verified",
        "banned",
        "ban_reason",
        "ban_expires",
        "created_at",
        "classification",
        "classification_override",
      ],
    })
    expect(
      columns.filter(({ column_name }) =>
        /token|secret|password|hash|key|code/.test(column_name),
      ),
    ).toEqual([])
    const [user] = await consoleSql<{ id: string }[]>`
      select id from console_read.users where id = ${seed.userId}`
    expect(user?.id).toBe(seed.userId)
    for (const statement of [
      consoleSql`select 1 from public.sessions limit 1`,
      consoleSql`select 1 from public.users limit 1`,
      consoleSql`select 1 from public.apikeys limit 1`,
      consoleSql`select 1 from public.accounts limit 1`,
      consoleSql`select 1 from public.user_last_sign_in limit 1`,
      consoleSql`select 1 from public.organization_model_costs limit 1`,
      consoleSql`select payload from public.crm_intake_outbox limit 1`,
      // Only the job changes a classification.
      consoleSql`select 1 from public.user_classifications limit 1`,
      consoleSql`select 1 from public.organization_classifications limit 1`,
      consoleSql`insert into public.user_classifications (user_id, override) values (${seed.userId}, 'internal')`,
      consoleSql`update public.organization_classifications set override = 'internal'`,
      // Only the job changes a link.
      consoleSql`select 1 from public.account_links limit 1`,
      consoleSql`insert into public.account_links (user_id, primary_user_id) values (${seed.userId}, ${otherUserId})`,
    ])
      await expect(statement).rejects.toThrow(/permission denied/)
  })

  it("reads the milestones of the CRM outbox, and none of its contacts", async () => {
    const at = new Date("2026-12-01T00:00:00.000Z")
    await getSystemDb()
      .insert(crmIntakeOutbox)
      .values([
        {
          id: generateObjectId("crmo"),
          source: "app-signup",
          userId: otherUserId,
          payload: {
            email: "contact@example.com",
            occurredAt: at.toISOString(),
          },
          occurredAt: at,
        },
        ...(["source-connected", "mcp-connected"] as const).map(
          (source, i) => ({
            id: generateObjectId("crmo"),
            source,
            userId: otherUserId,
            occurredAt: new Date(at.getTime() + (i + 1) * 60_000),
          }),
        ),
      ])
    try {
      const rows = await consoleSql<
        { user_id: string; milestone: string; occurred_at: Date }[]
      >`select * from console_read.milestones where user_id = ${otherUserId} order by occurred_at`
      expect(rows).toEqual([
        {
          user_id: otherUserId,
          milestone: "source-connected",
          occurred_at: new Date("2026-12-01T00:01:00.000Z"),
        },
        {
          user_id: otherUserId,
          milestone: "mcp-connected",
          occurred_at: new Date("2026-12-01T00:02:00.000Z"),
        },
      ])
    } finally {
      await getSystemDb()
        .delete(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, otherUserId))
    }
  })

  it("owns the schema console, which the app role cannot use", async () => {
    const [owner] = await consoleSql<{ owner: string }[]>`
      select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'console'`
    expect(owner?.owner).toBe(CONSOLE_ROLE_NAME)
    // The rights of the session user: the app role.
    const { rows } = await getSystemDb().execute<{
      console: boolean
      read: boolean
    }>(
      sql`select has_schema_privilege('console', 'USAGE') as console,
              has_schema_privilege('console_read', 'USAGE') as read`,
    )
    expect(rows).toEqual([{ console: false, read: false }])
  })
})

describe("the admin jobs", () => {
  it("refuses a run without requestId, requestedBy or approvedBy", async () => {
    for (const missing of ["requestId", "requestedBy", "approvedBy"]) {
      const input: Record<string, unknown> = request({ userId: otherUserId })
      delete input[missing]
      const handle = await consoleClient.runWorkflow(
        { name: "admin.revoke-sessions" },
        input,
      )
      await expect(handle.result(), missing).rejects.toThrow()
    }
  })

  it("bans and unbans a user", async () => {
    const until = new Date(Date.now() + 60 * 60 * 1000)
    // An organization key with no known maker, in an organization of the user.
    const legacyKey = await insertOrgKey()
    expect(
      await runAsConsole(
        "admin.ban-user",
        request({
          userId: otherUserId,
          reason: "Abuse",
          expiresAt: until.toISOString(),
          disableUnattributedOrgApiKeys: true,
        }),
      ),
    ).toEqual({
      ok: true,
      userId: otherUserId,
      disabledUnattributedOrgApiKeys: 1,
    })
    expect(await keyEnabled(legacyKey)).toBe(false)
    const banState = () =>
      getSystemDb()
        .select({
          banned: users.banned,
          banReason: users.banReason,
          banExpires: users.banExpires,
        })
        .from(users)
        .where(eq(users.id, otherUserId))
    expect(await banState()).toEqual([
      { banned: true, banReason: "Abuse", banExpires: until },
    ])

    await runAsConsole("admin.unban-user", request({ userId: otherUserId }))
    expect(await banState()).toEqual([
      { banned: false, banReason: null, banExpires: null },
    ])
  })

  it("revokes the sessions of a user", async () => {
    await getSystemDb()
      .insert(sessions)
      .values({
        id: generateObjectId("sess"),
        token: randomUUID(),
        userId: otherUserId,
        expiresAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      })
    expect(
      await runAsConsole(
        "admin.revoke-sessions",
        request({ userId: otherUserId }),
      ),
    ).toEqual({ ok: true, userId: otherUserId, revokedSessions: 1 })
  })

  it("keeps the last owner: no demotion and no removal", async () => {
    const params = { organizationId: seed.orgId, memberId: ownerMemberId }
    await expect(
      runAsConsole(
        "admin.set-member-role",
        request({ ...params, role: "admin" }),
      ),
    ).rejects.toThrow(/only owner/)
    await expect(
      runAsConsole("admin.remove-member", request(params)),
    ).rejects.toThrow(/only owner/)
    await expect(
      runAsConsole(
        "admin.remove-member",
        request({ organizationId: seed.orgId, memberId: "mbr_unknown" }),
      ),
    ).rejects.toThrow(/is not in organization/)
  })

  it("changes the role of a member, then removes the member", async () => {
    const params = { organizationId: seed.orgId, memberId: otherMemberId }
    expect(
      await runAsConsole(
        "admin.set-member-role",
        request({ ...params, role: "owner" }),
      ),
    ).toEqual({ ok: true, ...params, role: "owner", previousRole: "admin" })
    // With two owners, the first one may go down to admin.
    await runAsConsole(
      "admin.set-member-role",
      request({
        organizationId: seed.orgId,
        memberId: ownerMemberId,
        role: "admin",
      }),
    )
    await runAsConsole(
      "admin.set-member-role",
      request({
        organizationId: seed.orgId,
        memberId: ownerMemberId,
        role: "owner",
      }),
    )
    // A key that the member made, and one with no known maker: the
    // removal disables both.
    const keyId = await insertOrgKey()
    await getSystemDb()
      .insert(orgApiKeyCreators)
      .values({ apiKeyId: keyId, userId: otherUserId })
    const legacyKey = await insertOrgKey()
    expect(
      await runAsConsole(
        "admin.remove-member",
        request({ ...params, disableUnattributedOrgApiKeys: true }),
      ),
    ).toEqual({
      ok: true,
      ...params,
      userId: otherUserId,
      disabledOrgApiKeys: 1,
      disabledUnattributedOrgApiKeys: 1,
    })
    expect(await keyEnabled(keyId)).toBe(false)
    expect(await keyEnabled(legacyKey)).toBe(false)
    expect(
      await getSystemDb()
        .select({ id: members.id })
        .from(members)
        .where(eq(members.id, otherMemberId)),
    ).toEqual([])
  })

  it("refuses to delete an organization that does not exist", async () => {
    await expect(
      runAsConsole(
        "admin.delete-organization",
        request({ organizationId: "org_unknown" }),
      ),
    ).rejects.toThrow(/not found/)
  })

  it("deletes an organization with its members", async () => {
    const db = getSystemDb()
    const organizationId = await insertOrganization([[seed.userId, "owner"]])
    expect(
      await runAsConsole(
        "admin.delete-organization",
        request({ organizationId }),
      ),
    ).toEqual({ ok: true, organizationId })
    expect(
      await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, organizationId)),
    ).toEqual([])
    expect(
      await db
        .select({ id: members.id })
        .from(members)
        .where(inArray(members.organizationId, [organizationId])),
    ).toEqual([])
  })
})

describe("admin.delete-user", () => {
  /** A user with a session, a password account and a personal API key. */
  async function insertUser(): Promise<string> {
    const db = getSystemDb()
    const userId = generateObjectId("user")
    await db.insert(users).values({
      id: userId,
      name: "Leaving user",
      email: `leaving-${randomUUID()}@example.com`,
    })
    await db.insert(sessions).values({
      id: generateObjectId("sess"),
      token: randomUUID(),
      userId,
      expiresAt: new Date(Date.now() + 60_000),
    })
    await db.insert(accounts).values({
      id: generateObjectId("acct"),
      accountId: userId,
      providerId: "credential",
      userId,
    })
    await db.insert(apikeys).values({
      id: generateObjectId("key"),
      configId: "default",
      referenceId: userId,
      key: randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    return userId
  }

  /** The rows of the user that the delete removes. */
  async function remains(userId: string) {
    const db = getSystemDb()
    const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id)
    return {
      users: ids(
        await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId)),
      ),
      sessions: ids(
        await db
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.userId, userId)),
      ),
      accounts: ids(
        await db
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.userId, userId)),
      ),
      memberships: ids(
        await db
          .select({ id: members.id })
          .from(members)
          .where(eq(members.userId, userId)),
      ),
      personalApiKeys: ids(
        await db
          .select({ id: apikeys.id })
          .from(apikeys)
          .where(eq(apikeys.referenceId, userId)),
      ),
    }
  }

  const gone = {
    users: [],
    sessions: [],
    accounts: [],
    memberships: [],
    personalApiKeys: [],
  }

  const isBanned = async (userId: string) =>
    (
      await getSystemDb()
        .select({ banned: users.banned })
        .from(users)
        .where(eq(users.id, userId))
    )[0]?.banned

  async function insertInvitation(
    organizationId: string,
    email: string,
  ): Promise<string> {
    const invitationId = generateObjectId("invitation")
    await getSystemDb()
      .insert(invitations)
      .values({
        id: invitationId,
        organizationId,
        email,
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 60_000),
        inviterId: seed.userId,
      })
    return invitationId
  }

  const invitationExists = async (invitationId: string) =>
    (
      await getSystemDb()
        .select({ id: invitations.id })
        .from(invitations)
        .where(eq(invitations.id, invitationId))
    ).length > 0

  /** The organizations and the user that a test made. */
  async function removeTestRows(organizationIds: string[], userId: string) {
    await getSystemDb()
      .delete(organizations)
      .where(inArray(organizations.id, organizationIds))
    await getSystemDb().delete(users).where(eq(users.id, userId))
  }

  /**
   * True when a session waits for a lock in a query of `members`. A row lock
   * waits for the transaction that holds it, so `pg_locks` names no table.
   */
  async function waitsForMemberLock(): Promise<boolean> {
    const { rows } = await getSystemDb().execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_stat_activity
              where wait_event_type = 'Lock' and query like '%from "members"%'`,
    )
    return (rows[0]?.waiting ?? 0) > 0
  }

  it("refuses a user that does not exist", async () => {
    await expect(
      runAsConsole("admin.delete-user", request({ userId: "user_unknown" })),
    ).rejects.toThrow(/not found/)
  })

  it("deletes a user with no organization", async () => {
    const userId = await insertUser()
    expect(await remains(userId)).not.toEqual(gone)
    expect(
      await runAsConsole("admin.delete-user", request({ userId })),
    ).toEqual({
      ok: true,
      userId,
      deletedOrganizationIds: [],
    })
    expect(await remains(userId)).toEqual(gone)
  })

  it("purges the organization where the user is the only member", async () => {
    const userId = await insertUser()
    const organizationId = await insertOrganization([[userId, "owner"]])
    expect(
      await runAsConsole("admin.delete-user", request({ userId })),
    ).toEqual({
      ok: true,
      userId,
      deletedOrganizationIds: [organizationId],
    })
    expect(await remains(userId)).toEqual(gone)
    expect(await organizationExists(organizationId)).toBe(false)
  })

  it("keeps a shared organization, and deletes the keys that the user made", async () => {
    const userId = await insertUser()
    await getSystemDb()
      .insert(members)
      .values({
        id: generateObjectId("mbr"),
        organizationId: seed.orgId,
        userId,
        role: "admin",
        createdAt: new Date(),
      })
    const keyId = await insertOrgKey()
    await getSystemDb()
      .insert(orgApiKeyCreators)
      .values({ apiKeyId: keyId, userId })
    // Invitations to the email of the user, of each status: the email goes too.
    const [user] = await getSystemDb()
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
    if (!user) throw new Error("the test user is missing")
    const invitationId = await insertInvitation(seed.orgId, user.email)
    const answeredId = await insertInvitation(seed.orgId, user.email)
    await getSystemDb()
      .update(invitations)
      .set({ status: "accepted" })
      .where(eq(invitations.id, answeredId))
    expect(
      await runAsConsole("admin.delete-user", request({ userId })),
    ).toEqual({ ok: true, userId, deletedOrganizationIds: [] })
    expect(await remains(userId)).toEqual(gone)
    expect(await organizationExists(seed.orgId)).toBe(true)
    // The key that the user made is deleted: the user can enable it no more.
    expect(await keyEnabled(keyId)).toBeUndefined()
    expect(await invitationExists(invitationId)).toBe(false)
    expect(await invitationExists(answeredId)).toBe(false)
    expect(
      await getSystemDb()
        .select({ id: members.id })
        .from(members)
        .where(eq(members.id, ownerMemberId)),
    ).toEqual([{ id: ownerMemberId }])
  })

  it("fences the user first: a ban, and no new member of an organization to delete", async () => {
    const userId = await insertUser()
    const organizationId = await insertOrganization([[userId, "owner"]])
    try {
      expect(await fenceUserDeletion(userId)).toEqual([organizationId])
      expect(await isBanned(userId)).toBe(true)
      expect(await remains(userId)).toMatchObject({ sessions: [] })
      // A join after the fence, as an invitation accepted late: the
      // database refuses it.
      await expect(
        getSystemDb()
          .insert(members)
          .values({
            id: generateObjectId("mbr"),
            organizationId,
            userId: seed.userId,
            role: "member",
            createdAt: new Date(),
          }),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: expect.stringMatching(/is being deleted/),
        }),
      })
    } finally {
      await removeTestRows([organizationId], userId)
    }
  })

  it("waits for a change of role in progress, and refuses when it took the other owner", async () => {
    const userId = await insertUser()
    const organizationId = await insertOrganization([
      [userId, "owner"],
      [seed.userId, "owner"],
    ])
    try {
      // A change of role holds the member rows, as `withLockedMember` does.
      const { deletion } = await getSystemDb().transaction(async (tx) => {
        await tx
          .select({ id: members.id })
          .from(members)
          .where(eq(members.organizationId, organizationId))
          .for("update")
        const started = deleteFencedUser(userId).then(
          () => "deleted",
          (error: unknown) => error,
        )
        // Go on when the delete waits for the lock of the member rows.
        for (let poll = 0; !(await waitsForMemberLock()); poll++) {
          if (poll > 100) throw new Error("the delete never waited")
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        await tx
          .update(members)
          .set({ role: "member" })
          .where(
            and(
              eq(members.organizationId, organizationId),
              eq(members.userId, seed.userId),
            ),
          )
        return { deletion: started }
      })
      expect(await deletion).toMatchObject({
        message: expect.stringMatching(/only owner of organization/),
      })
      expect(await remains(userId)).toMatchObject({ users: [userId] })
    } finally {
      await removeTestRows([organizationId], userId)
    }
  })

  it("refuses the only owner of a shared organization, and changes nothing", async () => {
    const userId = await insertUser()
    const soleOrganizationId = await insertOrganization([[userId, "owner"]])
    const sharedOrganizationId = await insertOrganization([
      [userId, "owner"],
      [seed.userId, "member"],
    ])
    try {
      await expect(
        runAsConsole("admin.delete-user", request({ userId })),
      ).rejects.toThrow(/only owner of organization/)
      expect(await remains(userId)).toMatchObject({ users: [userId] })
      expect(await organizationExists(soleOrganizationId)).toBe(true)
      expect(await isBanned(userId)).toBe(false)
    } finally {
      await removeTestRows([soleOrganizationId, sharedOrganizationId], userId)
    }
  })
})

describe("admin.revoke-invite", () => {
  const inviteIds: string[] = []
  function newInviteId() {
    const inviteId = randomUUID()
    inviteIds.push(inviteId)
    return inviteId
  }
  const invite = async (inviteId: string) =>
    (
      await getSystemDb()
        .select({ userId: earlyAccessInviteRedemptions.userId })
        .from(earlyAccessInviteRedemptions)
        .where(eq(earlyAccessInviteRedemptions.inviteId, inviteId))
    )[0]

  afterAll(async () => {
    await getSystemDb()
      .delete(earlyAccessInviteRedemptions)
      .where(inArray(earlyAccessInviteRedemptions.inviteId, inviteIds))
  })

  it("revokes an invite, also in capitals and a second time", async () => {
    const inviteId = newInviteId()
    for (const typed of [inviteId.toUpperCase(), inviteId])
      expect(
        await runAsConsole("admin.revoke-invite", request({ inviteId: typed })),
      ).toEqual({ ok: true, inviteId })
    expect(await invite(inviteId)).toEqual({ userId: null })
  })

  it("refuses an invite that an account used, and keeps its user", async () => {
    const inviteId = newInviteId()
    const userId = generateObjectId("user")
    await getSystemDb()
      .insert(earlyAccessInviteRedemptions)
      .values({ inviteId, userId })
    const refusal = await runAsConsole(
      "admin.revoke-invite",
      request({ inviteId }),
    ).catch((error: unknown) => String(error))
    expect(refusal).toContain(`Invite ${inviteId} already made an account`)
    // The console role cannot read which account used an invite.
    expect(refusal).not.toContain(userId)
    expect(await invite(inviteId)).toEqual({ userId })
  })

  it("refuses an id that is not a UUID", async () => {
    await expect(
      runAsConsole("admin.revoke-invite", request({ inviteId: "invite-1" })),
    ).rejects.toThrow(/UUID/)
  })
})

describe("the fast path to off (admin.set-org-feature)", () => {
  it("turns billing off for an organization, and does not turn it on", async () => {
    await setOrgFeature(seed.orgId, "billing", "on")
    const set = (value: string) =>
      runAsConsole(
        "admin.set-org-feature",
        request({ organizationId: seed.orgId, feature: "billing", value }),
      )
    expect(await set("off")).toMatchObject({ previous: "on", value: "off" })
    expect(await isBillingFeatureOn(seed.orgId)).toBe(false)
    await expect(set("on")).rejects.toThrow()
  })

  it("refuses a feature that is not known", async () => {
    for (const feature of ["knowledge_plane", "no_such_feature"])
      await expect(
        runAsConsole(
          "admin.set-org-feature",
          request({ organizationId: seed.orgId, feature, value: "off" }),
        ),
      ).rejects.toThrow(/is not a known feature/)
  })
})

/** The rows of sign-in, membership and permission of a user. */
async function authState(userId: string) {
  const db = getSystemDb()
  return {
    user: await db.select().from(users).where(eq(users.id, userId)),
    memberships: await db
      .select()
      .from(members)
      .where(eq(members.userId, userId)),
    sessions: await db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, userId)),
  }
}

describe("admin.classify-accounts", () => {
  const userIds: string[] = []
  const organizationIds: string[] = []

  /** A user with an email at `domain`, in no organization. */
  async function insertUser(domain: string): Promise<string> {
    const userId = generateObjectId("user")
    await getSystemDb()
      .insert(users)
      .values({
        id: userId,
        name: "Classified user",
        email: `person-${randomUUID()}@${domain}`,
      })
    userIds.push(userId)
    return userId
  }

  async function newOrganization(
    memberRoles: Array<[userId: string, role: string]>,
  ): Promise<string> {
    const organizationId = await insertOrganization(memberRoles)
    organizationIds.push(organizationId)
    return organizationId
  }

  /** What the console reads: the classification and the override. */
  async function read(view: "users" | "organizations", id: string) {
    const rows = await consoleSql<
      { classification: string; classification_override: string | null }[]
    >`select classification, classification_override from ${consoleSql("console_read")}.${consoleSql(view)} where id = ${id}`
    return rows[0]
  }

  const classify = (
    target: string,
    ids: string[],
    classification: string,
  ): Promise<unknown> =>
    runAsConsole(
      "admin.classify-accounts",
      request({ target, ids, classification }),
    )

  it("serializes overlapping batches so the second audit sees the first edit", async () => {
    const a = await insertUser("one.fixture")
    const b = await insertUser("two.fixture")
    const [first, second] = await Promise.all([
      classifyAccounts({
        target: "user",
        ids: [a, b],
        classification: "internal",
      }),
      classifyAccounts({ target: "user", ids: [b, a], classification: "test" }),
    ])
    const last = (await read("users", a))?.classification
    expect((await read("users", b))?.classification).toBe(last)
    const original = { previous: { [a]: null, [b]: null } }
    if (last === "internal") {
      expect(second).toEqual(original)
      expect(first).toEqual({ previous: { [a]: "test", [b]: "test" } })
    } else {
      expect(last).toBe("test")
      expect(first).toEqual(original)
      expect(second).toEqual({ previous: { [a]: "internal", [b]: "internal" } })
    }
  })

  afterAll(async () => {
    const db = getSystemDb()
    if (organizationIds.length > 0)
      await db
        .delete(organizations)
        .where(inArray(organizations.id, organizationIds))
    if (userIds.length > 0)
      await db.delete(users).where(inArray(users.id, userIds))
  })

  it("classifies each user by the domain of the email, with no row, as the console's rule does", async () => {
    const expected: Array<[domain: string, classification: string]> = [
      ["ctxpipe.ai", "internal"],
      ["CTXPIPE.AI.", "internal"],
      ["team.ctxpipe.ai", "customer"],
      ["agents.ctxpipe.dev", "test"],
      ["ctxpipe.dev", "customer"],
      ["example.com", "test"],
      ["mail.example.org", "test"],
      ["Example.Net", "test"],
      ["example.com.au", "customer"],
      ["notexample.com", "customer"],
      ["build.test", "test"],
      ["host.invalid", "test"],
      ["localhost", "test"],
      ["example", "test"],
      ["made-up-customer.dev", "customer"],
    ]
    const ids: string[] = []
    for (const [domain] of expected) ids.push(await insertUser(domain))
    const rows = await consoleSql<
      { id: string; classification: string; classification_override: null }[]
    >`select id, classification, classification_override from console_read.users where id in ${consoleSql(ids)}`
    expect(
      ids.map((id) => rows.find((row) => row.id === id)),
      "console_read.users",
    ).toEqual(
      expected.map(([, classification], i) => ({
        id: ids[i],
        classification,
        classification_override: null,
      })),
    )
  })

  it("keeps an organization a customer, whatever its members and its name", async () => {
    const internalUser = await insertUser("ctxpipe.ai")
    const testUser = await insertUser("example.com")
    const organizationId = await newOrganization([
      [internalUser, "owner"],
      [testUser, "member"],
    ])
    await getSystemDb()
      .update(organizations)
      .set({ name: "ctxpipe internal test benchmark" })
      .where(eq(organizations.id, organizationId))
    expect(await read("organizations", organizationId)).toEqual({
      classification: "customer",
      classification_override: null,
    })
  })

  it("overrides a user, also with customer, resets it with auto, and changes no sign-in, membership or permission", async () => {
    const userId = await insertUser("example.com")
    const organizationId = await newOrganization([[userId, "owner"]])
    await getSystemDb()
      .insert(sessions)
      .values({
        id: generateObjectId("sess"),
        token: randomUUID(),
        userId,
        expiresAt: new Date(Date.now() + 60_000),
        updatedAt: new Date(),
      })
    const before = await authState(userId)

    expect(await classify("user", [userId], "customer")).toEqual({
      previousOverrides: { [userId]: null },
      ok: true,
      target: "user",
      ids: [userId],
      classification: "customer",
    })
    expect(await read("users", userId)).toEqual({
      classification: "customer",
      classification_override: "customer",
    })
    const input = request({
      target: "user",
      ids: [userId],
      classification: "internal",
    })
    const events: Record<string, unknown>[] = []
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: ({ event }) => {
        applyLogContract(event)
        events.push(event)
      },
    })
    try {
      const unrelatedId = randomUUID()
      const restricted = await runAsConsole("admin.classify-accounts", {
        ...input,
        orgSlug: "private-organization",
        telemetry: { "enduser.id": "private-user", "request.id": unrelatedId },
        params: {
          ...input.params,
          requestId: unrelatedId,
          otherId: "private@example.test",
        },
      })
      const audit = events.find(
        (e) =>
          e.step === "admin.classify-accounts" &&
          e["request.id"] === input.requestId,
      )
      expect(restricted).toEqual({
        ok: true,
        ...input.params,
        previousOverrides: { [userId]: "customer" },
      })
      expect(audit).toMatchObject({ target: "user", count: 1 })
      for (const field of [
        "ids",
        "classification",
        "previousOverrides",
        "otherId",
      ])
        expect(audit).not.toHaveProperty(field)
      expect(JSON.stringify(events)).not.toContain(userId)
      expect(audit?.["ctxpipe.actor.type"]).toBe("job")
      expect(audit?.["ctxpipe.org.slug"]).toBeUndefined()
      expect(audit?.["enduser.id"]).toBeUndefined()
      expect(JSON.stringify(events)).not.toContain(unrelatedId)
      expect(JSON.stringify(events)).not.toContain("private@example.test")
      expect(JSON.stringify(audit)).not.toContain("@")
    } finally {
      initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
    }
    expect(await read("users", userId)).toEqual({
      classification: "internal",
      classification_override: "internal",
    })
    // The organization of the user keeps its own classification.
    expect(await read("organizations", organizationId)).toEqual({
      classification: "customer",
      classification_override: null,
    })

    expect(await classify("user", [userId], "auto")).toEqual({
      previousOverrides: { [userId]: "internal" },
      ok: true,
      target: "user",
      ids: [userId],
      classification: "auto",
    })
    expect(await read("users", userId)).toEqual({
      classification: "test",
      classification_override: null,
    })
    expect(
      await getSystemDb()
        .select()
        .from(userClassifications)
        .where(eq(userClassifications.userId, userId)),
    ).toEqual([])
    expect(await authState(userId)).toEqual(before)
  })

  it("overrides and resets organizations in one run, and their members keep their own classification", async () => {
    const userId = await insertUser("made-up-customer.dev")
    const first = await newOrganization([[userId, "owner"]])
    const second = await newOrganization([[userId, "owner"]])
    const before = await authState(userId)

    await classify("organization", [first, second], "internal")
    for (const id of [first, second])
      expect(await read("organizations", id)).toEqual({
        classification: "internal",
        classification_override: "internal",
      })
    expect(await read("users", userId)).toEqual({
      classification: "customer",
      classification_override: null,
    })
    await classify("organization", [first], "auto")
    expect(await read("organizations", first)).toEqual({
      classification: "customer",
      classification_override: null,
    })
    expect(await read("organizations", second)).toEqual({
      classification: "internal",
      classification_override: "internal",
    })
    expect(await authState(userId)).toEqual(before)
  })

  it("flags the organization that the eval hydrate makes, and no organization that is there already", async () => {
    const suffix = randomUUID().slice(0, 8)
    const benchmark = {
      id: `org_orgbench_${suffix}`,
      slug: `orgbench-${suffix}`,
      name: `orgbench-${suffix}`,
    }
    organizationIds.push(benchmark.id)
    await createBenchmarkOrganization(benchmark)
    await createBenchmarkOrganization(benchmark)
    expect(await read("organizations", benchmark.id)).toEqual({
      classification: "test",
      classification_override: null,
    })

    // An operator can override a benchmark organization; auto brings back test.
    await classify("organization", [benchmark.id], "customer")
    expect(await read("organizations", benchmark.id)).toEqual({
      classification: "customer",
      classification_override: "customer",
    })
    await classify("organization", [benchmark.id], "auto")
    expect(await read("organizations", benchmark.id)).toEqual({
      classification: "test",
      classification_override: null,
    })

    // The hydrate does not flag an organization that it did not make.
    const tenant = await newOrganization([])
    const [row] = await getSystemDb()
      .select({ slug: organizations.slug, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, tenant))
    if (!row) throw new Error("the organization is missing")
    await createBenchmarkOrganization({ id: tenant, ...row })
    expect(await read("organizations", tenant)).toEqual({
      classification: "customer",
      classification_override: null,
    })
  })

  it("refuses a batch with an id that is not there, and changes none of the others", async () => {
    const userId = await insertUser("made-up-customer.dev")
    const organizationId = await newOrganization([[userId, "owner"]])
    await expect(
      classify("user", [userId, "user_missing"], "internal"),
    ).rejects.toThrow(/User not found. No classifications changed/)
    // An organization id is not a user, and a user id is not an organization.
    await expect(
      classify("user", [userId, organizationId], "internal"),
    ).rejects.toThrow(/User not found/)
    await expect(
      classify("organization", [organizationId, userId], "test"),
    ).rejects.toThrow(/Organization not found/)
    expect(await read("users", userId)).toEqual({
      classification: "customer",
      classification_override: null,
    })
    expect(await read("organizations", organizationId)).toEqual({
      classification: "customer",
      classification_override: null,
    })
  })

  it("refuses a run whose input is not valid", async () => {
    const userId = await insertUser("made-up-customer.dev")
    const ids = (count: number) =>
      Array.from({ length: count }, (_, i) => `${userId}${i}`)
    for (const params of [
      { ids: [userId], classification: "internal" },
      { target: "team", ids: [userId], classification: "internal" },
      { target: "user", ids: [userId] },
      { target: "user", ids: [userId], classification: "vip" },
      { target: "user", ids: [userId], classification: "Internal" },
      { target: "user", ids: userId, classification: "internal" },
      { target: "user", ids: [], classification: "internal" },
      { target: "user", ids: [userId, ...ids(50)], classification: "internal" },
      { target: "user", ids: [userId, userId], classification: "internal" },
      { target: "user", ids: [userId, ""], classification: "internal" },
      {
        target: "user",
        ids: [userId, "person@example.com"],
        classification: "internal",
      },
      {
        target: "user",
        ids: [userId, `${userId}' or '1'='1`],
        classification: "internal",
      },
    ])
      await expect(
        runAsConsole("admin.classify-accounts", request(params)),
        JSON.stringify(params),
      ).rejects.toThrow()
    expect(await read("users", userId)).toEqual({
      classification: "customer",
      classification_override: null,
    })
    // Fifty ids is the most: such a batch runs.
    const fifty = [userId]
    for (let i = 1; i < 50; i++)
      fifty.push(await insertUser("made-up-customer.dev"))
    await classify("user", fifty, "test")
    const rows = await consoleSql<{ classification: string }[]>`
      select classification from console_read.users where id in ${consoleSql(fifty)}`
    expect(rows.map((row) => row.classification)).toEqual(
      fifty.map(() => "test"),
    )
  })

  it("deletes the classification with its user or organization", async () => {
    const userId = await insertUser("made-up-customer.dev")
    const organizationId = await insertOrganization([[userId, "owner"]])
    await classify("user", [userId], "internal")
    await classify("organization", [organizationId], "test")
    const db = getSystemDb()
    await db.delete(organizations).where(eq(organizations.id, organizationId))
    await db.delete(users).where(eq(users.id, userId))
    expect(
      await db
        .select()
        .from(userClassifications)
        .where(eq(userClassifications.userId, userId)),
    ).toEqual([])
    expect(
      await db
        .select()
        .from(organizationClassifications)
        .where(eq(organizationClassifications.organizationId, organizationId)),
    ).toEqual([])
  })
})

describe("admin.link-accounts", () => {
  const userIds: string[] = []

  /** A user in no organization, with a verified email unless told. */
  async function insertUser(emailVerified = true): Promise<string> {
    const userId = generateObjectId("user")
    await getSystemDb()
      .insert(users)
      .values({
        id: userId,
        name: "Linked user",
        email: `person-${randomUUID()}@example.com`,
        emailVerified,
      })
    userIds.push(userId)
    return userId
  }

  afterAll(async () => {
    if (userIds.length > 0)
      await getSystemDb().delete(users).where(inArray(users.id, userIds))
  })

  const link = (
    operation: string,
    primaryUserId: string,
    userId: string,
  ): Promise<unknown> =>
    runAsConsole(
      "admin.link-accounts",
      request({ operation, primaryUserId, userId }),
    )

  /** What the console reads: the secondaries of each primary of `ids`. */
  async function groups(ids: string[]) {
    const rows = await consoleSql<
      { primary_user_id: string; user_id: string; linked_at: Date }[]
    >`select * from console_read.account_links
      where primary_user_id in ${consoleSql(ids)} or user_id in ${consoleSql(ids)}
      order by primary_user_id, user_id`
    for (const row of rows) expect(row.linked_at).toBeInstanceOf(Date)
    return rows.map((row) => [row.primary_user_id, row.user_id])
  }

  /** The rows of sign-in, verification, access and classification of a user. */
  async function linkState(userId: string) {
    const db = getSystemDb()
    return {
      ...(await authState(userId)),
      accounts: await db
        .select()
        .from(accounts)
        .where(eq(accounts.userId, userId)),
      classification: await db
        .select()
        .from(userClassifications)
        .where(eq(userClassifications.userId, userId)),
    }
  }

  it("links and unlinks the accounts of one person, one console row for each secondary, and changes nothing else", async () => {
    const primary = await insertUser()
    const second = await insertUser()
    const third = await insertUser()
    const organizationId = await insertOrganization([
      [primary, "owner"],
      [second, "member"],
    ])
    await getSystemDb()
      .insert(userClassifications)
      .values({ userId: third, override: "internal" })
    const before = await Promise.all([primary, second, third].map(linkState))

    expect(await link("link", primary, second)).toEqual({
      ok: true,
      operation: "link",
      primaryUserId: primary,
      userId: second,
    })
    await link("link", primary, third)
    expect(await groups([primary])).toEqual(
      [
        [primary, second],
        [primary, third],
      ].sort(),
    )
    expect(await Promise.all([primary, second, third].map(linkState))).toEqual(
      before,
    )

    expect(await link("unlink", primary, third)).toEqual({
      ok: true,
      operation: "unlink",
      primaryUserId: primary,
      userId: third,
    })
    expect(await groups([primary, third])).toEqual([[primary, second]])
    await getSystemDb()
      .delete(organizations)
      .where(eq(organizations.id, organizationId))
  })

  it("refuses self, missing and unverified accounts, nesting, a second group, a stale change and an 11th account", async () => {
    const primary = await insertUser()
    const member = await insertUser()
    const unverified = await insertUser(false)
    const otherPrimary = await insertUser()
    const otherMember = await insertUser()
    await link("link", primary, member)
    await link("link", otherPrimary, otherMember)
    const state = () => groups([primary, member, otherPrimary, otherMember])
    const before = await state()

    for (const [operation, primaryUserId, userId, refusal] of [
      ["link", primary, primary, /cannot link to itself/],
      ["unlink", primary, primary, /cannot link to itself/],
      ["link", primary, "user_missing", /User not found/],
      ["link", "user_missing", member, /User not found/],
      ["unlink", primary, "user_missing", /not found/],
      ["link", primary, unverified, /verified email/],
      ["link", unverified, otherMember, /verified email/],
      ["link", primary, member, /already linked to/],
      ["link", otherPrimary, member, /already linked to/],
      // The UI sends the primary of the group, never a secondary.
      ["link", member, await insertUser(), /use the primary account/],
      // No nested group: a primary does not become a secondary.
      ["link", primary, otherPrimary, /primary account of a group/],
      // Stale: the account is not, or no more, in this group.
      ["unlink", otherPrimary, member, /is not linked to/],
      ["unlink", member, primary, /is not linked to/],
      ["unlink", primary, await insertUser(), /is not linked to/],
    ] as const)
      await expect(
        link(operation, primaryUserId, userId),
        `${operation} ${refusal}`,
      ).rejects.toThrow(refusal)
    expect(await state()).toEqual(before)

    // Ten accounts is the most: nine secondaries.
    for (let i = 1; i < 9; i++) await link("link", primary, await insertUser())
    expect(await groups([primary])).toHaveLength(9)
    await expect(link("link", primary, await insertUser())).rejects.toThrow(
      /at most 10 accounts/,
    )
    expect(await groups([primary])).toHaveLength(9)
  })

  it("unlinks an account that is not verified now", async () => {
    const primary = await insertUser()
    const member = await insertUser()
    await link("link", primary, member)
    await getSystemDb()
      .update(users)
      .set({ emailVerified: false })
      .where(inArray(users.id, [primary, member]))
    await link("unlink", primary, member)
    expect(await groups([primary, member])).toEqual([])
  })

  it("refuses a run whose input is not valid", async () => {
    const primary = await insertUser()
    const member = await insertUser()
    for (const params of [
      { primaryUserId: primary, userId: member },
      {
        operation: "link",
        primaryUserId: primary,
        userId: member,
        unexpected: true,
      },
      { operation: "merge", primaryUserId: primary, userId: member },
      { operation: "link", userId: member },
      { operation: "link", primaryUserId: primary },
      { operation: "link", primaryUserId: "", userId: member },
      { operation: "link", primaryUserId: primary, userId: [member] },
      {
        operation: "link",
        primaryUserId: primary,
        userId: "person@example.com",
      },
      {
        operation: "link",
        primaryUserId: `${primary}' or '1'='1`,
        userId: member,
      },
      { operation: "link", primaryUserId: primary, userId: "u".repeat(129) },
    ])
      await expect(
        runAsConsole("admin.link-accounts", request(params)),
        JSON.stringify(params),
      ).rejects.toThrow()
    expect(await groups([primary, member])).toEqual([])
  })

  it("refuses a run that an agent asked for", async () => {
    const primary = await insertUser()
    const member = await insertUser()
    for (const operation of ["link", "unlink"])
      await expect(
        runAsConsole("admin.link-accounts", {
          ...request({ operation, primaryUserId: primary, userId: member }),
          requestedBy: {
            kind: "agent",
            host: "agent-host",
            runUrl: "https://agents.example.com/runs/1",
          },
        }),
      ).rejects.toThrow(/Only an operator/)
    expect(await groups([primary, member])).toEqual([])
  })

  it("serializes changes that touch one account: no nesting and no 11th account", async () => {
    const a = await insertUser()
    const b = await insertUser()
    const c = await insertUser()
    // b would become a secondary and a primary at the same time.
    const nested = await Promise.allSettled([
      changeAccountLink({ operation: "link", primaryUserId: a, userId: b }),
      changeAccountLink({ operation: "link", primaryUserId: b, userId: c }),
    ])
    expect(nested.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ])
    const rows = await getSystemDb()
      .select()
      .from(accountLinks)
      .where(inArray(accountLinks.userId, [a, b, c]))
    expect(rows).toHaveLength(1)
    const [linkRow] = rows
    expect(rows.some((row) => row.primaryUserId === linkRow?.userId)).toBe(
      false,
    )

    const primary = await insertUser()
    for (let i = 0; i < 7; i++)
      await changeAccountLink({
        operation: "link",
        primaryUserId: primary,
        userId: await insertUser(),
      })
    const last = await Promise.allSettled(
      [await insertUser(), await insertUser(), await insertUser()].map(
        (userId) =>
          changeAccountLink({
            operation: "link",
            primaryUserId: primary,
            userId,
          }),
      ),
    )
    expect(last.filter((result) => result.status === "fulfilled")).toHaveLength(
      2,
    )
    expect(await groups([primary])).toHaveLength(9)
  })

  it("deletes the link of a deleted secondary, and the group of a deleted primary", async () => {
    const primary = await insertUser()
    const first = await insertUser()
    const second = await insertUser()
    const third = await insertUser()
    for (const userId of [first, second, third])
      await link("link", primary, userId)
    const db = getSystemDb()
    await db.delete(users).where(eq(users.id, first))
    expect(await groups([primary])).toEqual(
      [
        [primary, second],
        [primary, third],
      ].sort(),
    )
    await db.delete(users).where(eq(users.id, primary))
    expect(await groups([primary, second, third])).toEqual([])
    // The accounts that stay can link again.
    await link("link", second, third)
    expect(await groups([second])).toEqual([[second, third]])
  })
})
