import { randomUUID } from "node:crypto"

import { and, eq, inArray, sql } from "drizzle-orm"
import { OpenWorkflow, type Worker } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { ownerUrlForMigrate } from "../../db/owner-migrate-url.js"
import { CONSOLE_ROLE_NAME } from "../../db/provision-console-role.js"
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
import { organizationMcpQueries } from "../../db/schema/organization-mcp-queries.js"
import { organizationExists } from "../../domain/organization-admin.js"
import { deleteFencedUser, fenceUserDeletion } from "../../domain/user-admin.js"
import { generateObjectId } from "../../lib/id.js"
import { openWorkflowNamespaceId } from "../namespace.js"
import { connectOpenWorkflowBackend } from "../storable-backend.js"
import * as admin from "./admin.js"

/*
 * The operator console's path: it connects as `ctxpipe_console` and enqueues
 * an `admin.*` run by name with OpenWorkflow alone (no ctxpipe code), and the
 * worker runs it as the app role. The test connects as the owner and takes
 * the console role, so the row-level security of that role applies.
 */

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
      // No user and no organization.
      mcp_query_places: [
        "hour",
        "country",
        "city",
        "latitude",
        "longitude",
        "queries",
      ],
      members: ["id", "organization_id", "user_id", "role", "created_at"],
      milestones: ["user_id", "milestone", "occurred_at"],
      organization_model_costs: [
        "organization_id",
        "hour",
        "stage",
        "cost_usd",
      ],
      // No user and no place.
      organization_queries: ["organization_id", "hour", "queries"],
      organizations: ["id", "name", "slug", "created_at"],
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
      consoleSql`select 1 from public.mcp_query_places limit 1`,
      consoleSql`select 1 from public.organization_model_costs limit 1`,
      consoleSql`select 1 from public.organization_mcp_queries limit 1`,
      consoleSql`select payload from public.crm_intake_outbox limit 1`,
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

  it("reads the MCP queries of each organization, with no organization context", async () => {
    const hour = new Date("2026-12-01T10:00:00.000Z")
    // The organization's delete removes the row.
    await withOrgDbContext(seed.orgId, (db) =>
      db
        .insert(organizationMcpQueries)
        .values({ orgId: seed.orgId, hour, queries: 7 }),
    )
    const rows = await consoleSql<
      { organization_id: string; hour: Date; queries: number }[]
    >`select * from console_read.organization_queries where organization_id = ${seed.orgId}`
    expect(rows).toEqual([{ organization_id: seed.orgId, hour, queries: 7 }])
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
  it("refuses each feature: no feature is known", async () => {
    for (const feature of ["knowledge_plane", "no_such_feature"])
      await expect(
        runAsConsole(
          "admin.set-org-feature",
          request({ organizationId: seed.orgId, feature, value: "off" }),
        ),
      ).rejects.toThrow(/is not a known feature/)
  })
})
