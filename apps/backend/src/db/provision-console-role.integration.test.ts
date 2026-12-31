import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ownerUrlForMigrate } from "./owner-migrate-url.js"
import {
  CONSOLE_ROLE_NAME,
  provisionConsoleRole,
} from "./provision-console-role.js"
import { provisionJobHistoryPolicies } from "./provision-job-history-policies.js"

/*
 * The migrate role of RDS: the master user is not a superuser. It made the
 * console role, so it has only ADMIN OPTION on it, and it has ADMIN OPTION
 * on `rds_iam` (here a plain role). A membership of the migrate role in the
 * console role makes it a member of `rds_iam`, and RDS then refuses its
 * password (CTX-1749).
 */
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const database = `ctxpipe_test_console_role_${suffix}`
const migrateRole = `ctxpipe_migrate_test_${suffix}`
const password = "migrate-password-1"
const consoleRoleIdent = `"${CONSOLE_ROLE_NAME}"`

let admin: pg.Client
let pool: pg.Pool

/** The migrate role's rights in a role: through a membership, or SET ROLE. */
async function migrateRoleRights(role: string) {
  const result = await pool.query<{ usage: boolean; set: boolean }>(
    "SELECT pg_has_role(current_user, $1, 'USAGE') AS usage, pg_has_role(current_user, $1, 'SET') AS set",
    [role],
  )
  return result.rows[0]
}

/** What the step makes, apart from the migrate role's memberships. */
async function provisioned() {
  const result = await pool.query(
    `SELECT
       (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'console') AS console_owner,
       (SELECT nspacl::text FROM pg_namespace WHERE nspname = 'console') AS console_acl,
       (SELECT array_agg(table_name::text ORDER BY table_name) FROM information_schema.views WHERE table_schema = 'console_read') AS views,
       has_table_privilege($1, 'console_read.users', 'SELECT') AS reads_users,
       has_table_privilege($1, 'console_read.user_places', 'SELECT') AS reads_places,
       has_table_privilege($1, 'public.user_last_sign_in', 'SELECT') AS reads_place_table,
       has_table_privilege($1, 'console_read.milestones', 'SELECT') AS reads_milestones,
       has_table_privilege($1, 'public.crm_intake_outbox', 'SELECT') AS reads_outbox,
       (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema = 'console_read' AND table_name = 'user_places') AS place_columns,
       (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'console_read' AND table_name <> 'user_places' AND column_name IN ('country', 'city', 'latitude', 'longitude')) AS places_elsewhere,
       has_table_privilege($1, 'openworkflow.workflow_runs', 'INSERT') AS inserts_runs,
       (SELECT relrowsecurity FROM pg_class WHERE oid = 'openworkflow.workflow_runs'::regclass) AS rls,
       (SELECT count(*)::int FROM pg_policies WHERE policyname = 'console_admin_runs_only') AS policies,
       pg_has_role($1, 'rds_iam', 'MEMBER') AS console_iam`,
    [CONSOLE_ROLE_NAME],
  )
  return result.rows[0]
}

describe("provisionConsoleRole as a migrate role that is not a superuser", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    const ownerUrl = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
    admin = new pg.Client({ connectionString: ownerUrl.toString() })
    await admin.connect()
    // Other runs on the same server can use `rds_iam` too, so the test
    // does not drop it. As a plain role it has no effect.
    await admin.query(
      "DO $$ BEGIN CREATE ROLE rds_iam; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    )
    await admin.query(
      `CREATE ROLE "${migrateRole}" LOGIN CREATEROLE PASSWORD '${password}'`,
    )
    await admin.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CONSOLE_ROLE_NAME}') THEN
           CREATE ROLE ${consoleRoleIdent} LOGIN;
         END IF;
       END $$`,
    )
    for (const role of [consoleRoleIdent, "rds_iam"])
      await admin.query(
        `GRANT ${role} TO "${migrateRole}" WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`,
      )
    await admin.query(`CREATE DATABASE "${database}" OWNER "${migrateRole}"`)

    const url = new URL(ownerUrl)
    url.pathname = `/${database}`
    url.username = migrateRole
    url.password = password
    pool = new pg.Pool({ connectionString: url.toString() })
    pool.on("error", (error) => console.warn("Pool error at teardown", error))
    await pool.query(`
      CREATE TABLE public.users (id text, name text, email text, email_verified boolean, banned boolean, ban_reason text, ban_expires timestamptz, created_at timestamptz);
      CREATE TABLE public.organizations (id text, name text, slug text, created_at timestamptz);
      CREATE TABLE public.members (id text, organization_id text, user_id text, role text, created_at timestamptz);
      CREATE TABLE public.invitations (id text, organization_id text, email text, role text, status text, expires_at timestamptz, inviter_id text, created_at timestamptz);
      CREATE TABLE public.sessions (id text, user_id text, active_organization_id text, ip_address text, user_agent text, created_at timestamptz, expires_at timestamptz);
      CREATE TABLE public.crm_intake_outbox (id text, source text, user_id text, payload jsonb, occurred_at timestamptz);
      CREATE TABLE public.user_last_sign_in (user_id text, signed_in_at timestamptz, country varchar(2), city varchar(100), latitude numeric(3,1), longitude numeric(4,1), place_recorded_at timestamptz);
      CREATE TABLE public.organization_model_costs (org_id text, hour timestamptz, stage text, cost_usd float8);
      CREATE TABLE public.organization_plans (organization_id text, billing_ref text, name text, source_limit int, state text, as_of timestamptz);
      CREATE TABLE public.user_classifications (user_id text, override text);
      CREATE TABLE public.organization_classifications (organization_id text, benchmark boolean, override text);
      CREATE TABLE public.account_links (user_id text, primary_user_id text, linked_at timestamptz);
      CREATE TABLE public.audit_events (id text, occurred_at timestamptz, action text, outcome text, actor_id text, organization_id text, target_id text, role text);
      CREATE SCHEMA openworkflow;
      CREATE TABLE openworkflow.workflow_runs (namespace_id text, id text, input jsonb, workflow_name text, status text, attempts int, worker_id text, parent_step_attempt_id text);
      CREATE TABLE openworkflow.step_attempts (namespace_id text, id text, workflow_run_id text);
    `)
    // Migrate limits the rows of the console before it gives it the table.
    await provisionJobHistoryPolicies(pool)
  })

  afterAll(async () => {
    await pool?.end()
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    // The migrate role granted rds_iam to the console role.
    await admin?.query(
      `REVOKE rds_iam FROM ${consoleRoleIdent} GRANTED BY "${migrateRole}"`,
    )
    await admin?.query(`DROP ROLE IF EXISTS "${migrateRole}"`)
    await admin?.end()
  })

  it("makes the console schema, views, grants and policy, and leaves no membership", async () => {
    await provisionConsoleRole(pool)
    expect(await migrateRoleRights(CONSOLE_ROLE_NAME)).toEqual({
      usage: false,
      set: false,
    })
    expect(await migrateRoleRights("rds_iam")).toEqual({
      usage: false,
      set: false,
    })
    expect(await provisioned()).toEqual({
      console_owner: CONSOLE_ROLE_NAME,
      console_acl: `{${CONSOLE_ROLE_NAME}=UC/${CONSOLE_ROLE_NAME}}`,
      views: [
        "account_links",
        "audit_events",
        "invitations",
        "members",
        "milestones",
        "organization_model_costs",
        "organization_plans",
        "organizations",
        "sessions",
        "user_places",
        "users",
      ],
      reads_users: true,
      reads_places: true,
      reads_place_table: false,
      reads_milestones: true,
      reads_outbox: false,
      place_columns: [
        "user_id",
        "signed_in_at",
        "country",
        "city",
        "latitude",
        "longitude",
        "place_recorded_at",
      ],
      // An agent's read of a user (`users`, `sessions`) holds no place.
      places_elsewhere: 0,
      inserts_runs: true,
      rls: true,
      policies: 1,
      console_iam: true,
    })
  })

  it("leaves no membership on a second run, and changes nothing", async () => {
    const before = await provisioned()
    await provisionConsoleRole(pool)
    expect(await migrateRoleRights(CONSOLE_ROLE_NAME)).toEqual({
      usage: false,
      set: false,
    })
    expect(await provisioned()).toEqual(before)
  })

  it("removes the membership that an earlier migrate left", async () => {
    const before = await provisioned()
    await pool.query(`GRANT ${consoleRoleIdent} TO CURRENT_USER`)
    expect(await migrateRoleRights("rds_iam")).toEqual({
      usage: true,
      set: true,
    })
    await provisionConsoleRole(pool)
    expect(await migrateRoleRights(CONSOLE_ROLE_NAME)).toEqual({
      usage: false,
      set: false,
    })
    expect(await migrateRoleRights("rds_iam")).toEqual({
      usage: false,
      set: false,
    })
    expect(await provisioned()).toEqual(before)
  })

  it("lets the earlier release make its views again after the documented drop, and the next migrate adds the classification back", async () => {
    const columns = async (view: string) =>
      (
        await pool.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'console_read' AND table_name = $1 ORDER BY ordinal_position",
          [view],
        )
      ).rows.map((row) => row.column_name)
    const classified = {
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
      organizations: [
        "id",
        "name",
        "slug",
        "created_at",
        "classification",
        "classification_override",
      ],
    }
    // The definitions of the release before the classification
    // (ADR-074 decision 7).
    const earlier = {
      users:
        "SELECT id, name, email, email_verified, banned, ban_reason, ban_expires, created_at FROM public.users",
      organizations:
        "SELECT id, name, slug, created_at FROM public.organizations",
    }
    expect(await columns("users")).toEqual(classified.users)
    expect(await columns("organizations")).toEqual(classified.organizations)

    // CREATE OR REPLACE VIEW cannot drop a column, so the migrate of the
    // earlier release fails until the step of the rollback drops the views.
    await expect(
      pool.query(
        `CREATE OR REPLACE VIEW console_read.users AS ${earlier.users}`,
      ),
    ).rejects.toThrow(/cannot drop columns from view/)
    await pool.query("DROP VIEW console_read.users, console_read.organizations")
    for (const [name, query] of Object.entries(earlier)) {
      await pool.query(
        `CREATE OR REPLACE VIEW console_read.${name} AS ${query}`,
      )
      await pool.query(
        `GRANT SELECT ON console_read.${name} TO ${consoleRoleIdent}`,
      )
    }
    expect(await columns("users")).toEqual(classified.users.slice(0, -2))
    expect(await columns("organizations")).toEqual(
      classified.organizations.slice(0, -2),
    )

    // The next upgrade adds the columns at the end again.
    await provisionConsoleRole(pool)
    expect(await columns("users")).toEqual(classified.users)
    expect(await columns("organizations")).toEqual(classified.organizations)
    expect((await provisioned())?.reads_users).toBe(true)
  })

  it("makes the console schema again with no membership left", async () => {
    // The superuser drops it: the migrate role is not its owner.
    const ownerUrl = new URL(ownerUrlForMigrate(process.env.DATABASE_URL ?? ""))
    ownerUrl.pathname = `/${database}`
    const owner = new pg.Client({ connectionString: ownerUrl.toString() })
    await owner.connect()
    try {
      await owner.query("DROP SCHEMA console")
    } finally {
      await owner.end()
    }
    await provisionConsoleRole(pool)
    expect(await migrateRoleRights(CONSOLE_ROLE_NAME)).toEqual({
      usage: false,
      set: false,
    })
    expect((await provisioned())?.console_owner).toBe(CONSOLE_ROLE_NAME)
  })
})
