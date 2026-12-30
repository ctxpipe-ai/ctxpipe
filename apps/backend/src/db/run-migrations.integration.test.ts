import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { describeMigrateError } from "./describe-migrate-error.js"
import { ownerUrlForMigrate } from "./owner-migrate-url.js"
import { provisionAppRole } from "./provision-app-role.js"
import { runMigrations } from "./run-migrations.js"

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const database = `ctxpipe_test_run_migrations_${suffix}`
// A role of this run only, so that the shared ctxpipe_app is not changed.
const roleName = `ctxpipe_app_test_${suffix}`
const password = "role-password-1"
// A role as the Neon API makes it: a member of a group with BYPASSRLS.
const apiRoleName = `ctxpipe_app_api_${suffix}`
const apiGroupName = `neon_superuser_test_${suffix}`

const migrationsFolder = fileURLToPath(
  new URL("../../migrations", import.meta.url),
)

let admin: pg.Client
let pool: pg.Pool
let databaseUrl: string

async function tableExists(name: string): Promise<boolean> {
  const result = await pool.query<{ found: string | null }>(
    "SELECT to_regclass($1) AS found",
    [name],
  )
  return result.rows[0]?.found !== null
}

async function appliedMigrations(): Promise<number> {
  const result = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM "drizzle"."__drizzle_migrations"`,
  )
  return Number(result.rows[0]?.n)
}

/** Connect as the test role with its password and read one table. */
async function readAsRole(): Promise<void> {
  const url = new URL(databaseUrl)
  url.username = roleName
  url.password = password
  const client = new pg.Client({ connectionString: url.toString() })
  await client.connect()
  try {
    await client.query(`SELECT count(*) FROM "organizations"`)
  } finally {
    await client.end()
  }
}

describe("runMigrations", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    const ownerUrl = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
    admin = new pg.Client({ connectionString: ownerUrl.toString() })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}"`)
    ownerUrl.pathname = `/${database}`
    databaseUrl = ownerUrl.toString()
    pool = new pg.Pool({ connectionString: databaseUrl })
    // DROP DATABASE ... WITH (FORCE) in afterAll can end a socket that
    // pool.end() has not closed yet. The pool re-emits that FATAL 57P01 as a
    // pool "error" event, which throws when nothing listens.
    pool.on("error", (error) => console.warn("Pool error at teardown", error))
  })

  afterAll(async () => {
    await pool?.end()
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin?.query(`DROP ROLE IF EXISTS "${roleName}"`)
    await admin?.query(`DROP ROLE IF EXISTS "${apiRoleName}"`)
    await admin?.query(`DROP ROLE IF EXISTS "${apiGroupName}"`)
    await admin?.end()
  })

  it("stops before any change when the role is missing and no password is given", async () => {
    await expect(
      runMigrations({
        connectionString: databaseUrl,
        appRolePassword: undefined,
        roleName,
      }),
    ).rejects.toThrow(
      /does not exist and DATABASE_APP_PASSWORD is not set[\s\S]*Docker Compose[\s\S]*AWS CDK[\s\S]*Hosted \(AWS\)[\s\S]*Secrets Manager/,
    )
    expect(await tableExists("public.organizations")).toBe(false)
    expect(await tableExists("drizzle.__drizzle_migrations")).toBe(false)
  })

  it("creates the role from the password, then migrates and grants", async () => {
    await runMigrations({
      connectionString: databaseUrl,
      appRolePassword: password,
      roleName,
    })
    expect(await tableExists("public.organizations")).toBe(true)
    expect(await tableExists("openworkflow.workflow_runs")).toBe(true)
    await readAsRole()
  })

  it("has the SQL of each migration folder: the migrator skips a folder without it and gives no error", () => {
    const without = readdirSync(migrationsFolder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter(
        (name) => !existsSync(join(migrationsFolder, name, "migration.sql")),
      )
    expect(without).toEqual([])
  })

  it("isolates each table with an organization column, except the tables of the list", async () => {
    const { rows } = await pool.query<{
      name: string
      column: string
      enabled: boolean
      policies: unknown
    }>(
      `SELECT c.relname AS name, a.attname AS column, c.relrowsecurity AS enabled,
         (SELECT json_agg(json_build_object('command', p.polcmd,
            'permissive', p.polpermissive, 'roles', p.polroles::text,
            'using', pg_get_expr(p.polqual, p.polrelid),
            'check', pg_get_expr(p.polwithcheck, p.polrelid)))
          FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
         AND a.attname IN ('org_id', 'organization_id') AND NOT a.attisdropped
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
    )
    const isolated = ({ column, enabled, policies }: (typeof rows)[number]) => {
      const own = `(${column} = current_setting('app.organization_id'::text, true))`
      // One policy for all commands and all roles ({0}): a second one beside it
      // would widen it.
      const policy = [
        {
          command: "*",
          permissive: true,
          roles: "{0}",
          using: own,
          check: own,
        },
      ]
      return enabled && isDeepStrictEqual(policies, policy)
    }
    // Add a table only when code must use it with no organization context. Each
    // other table gets the `org_isolation` policy (ADR-042).
    expect(
      rows
        .filter((table) => !isolated(table))
        .map(({ name }) => name)
        .sort(),
    ).toEqual([
      // A Better Auth hook writes it, and a sign-in has no organization. Its
      // own policies let an organization read only its own events, and let no
      // role of the app change one (ADR-084).
      "audit_events",
      // A webhook finds the organization of a connection here, before it has an
      // organization context. It holds no secret (ADR-042).
      "connection_directory",
      // A Better Auth hook counts the invitation emails.
      "invitation_email_days",
      // Better Auth: a user reads an invitation before the user is a member
      // (ADR-042).
      "invitations",
      // Better Auth: it gives the organizations of a user, before one is
      // selected (ADR-042).
      "members",
      // It gives the organizations of one OAuth grant or personal API key,
      // before one is selected. Each query names the grant or the key of the
      // caller (ADR-051).
      "oauth_grant_organizations",
      // State of the operator: only operator jobs and the eval hydrate write it,
      // and the console reads it across organizations. No API returns it
      // (ADR-074).
      "organization_classifications",
      // State of the operator: only the job admin.delete-user writes it. A
      // trigger on `members` reads it on an insert.
      "organization_deletions",
    ])
  })

  it("with no password and an existing role, keeps the password and runs every backfill", async () => {
    const migrationsBefore = await appliedMigrations()
    await pool.query(
      `INSERT INTO "organizations" ("id", "name", "slug", "created_at") VALUES ('org_run_migrations', 'Acme', 'acme-run-migrations', now())`,
    )
    await pool.query(
      `INSERT INTO "repositories" ("id", "org_id", "name", "git_url") VALUES ('repo_run_migrations', 'org_run_migrations', 'kept', 'https://github.com/acme/kept')`,
    )
    // A row with no org_id that the trigger did not fill, as after a rollback.
    const owner = await pool.connect()
    try {
      await owner.query("SET session_replication_role = replica")
      await owner.query(
        `INSERT INTO "repository_checkouts" ("id", "repository_id", "checkout_key") VALUES ('checkout_null_org', 'repo_run_migrations', 'main')`,
      )
    } finally {
      await owner.query("SET session_replication_role = origin")
      owner.release()
    }

    // A Workspace with two main-era units and one unit from git, and a
    // Workspace with no projection: the legacy count is not known yet.
    await pool.query(
      `INSERT INTO "workspaces" ("id", "org_id", "slug", "display_name", "workspace_repository_url", "active_projection_sha") VALUES
        ('ws_run_migrations_legacy', 'org_run_migrations', 'legacy', 'Legacy', 'https://github.com/acme/legacy', 'sha_legacy'),
        ('ws_run_migrations_new', 'org_run_migrations', 'new', 'New', 'https://github.com/acme/new', null)`,
    )
    await pool.query(
      `INSERT INTO "workspace_knowledge_units" ("serving_id", "org_id", "workspace_id", "path", "source", "body", "projection_sha") VALUES
        ('unit_run_migrations_1', 'org_run_migrations', 'ws_run_migrations_legacy', 'knowledge/a.md', 'legacy', 'A', 'sha_legacy'),
        ('unit_run_migrations_2', 'org_run_migrations', 'ws_run_migrations_legacy', 'knowledge/b.md', 'legacy', 'B', 'sha_legacy'),
        ('unit_run_migrations_3', 'org_run_migrations', 'ws_run_migrations_legacy', 'knowledge/c.md', null, 'C', 'sha_legacy')`,
    )
    const legacyCounts = async () =>
      Object.fromEntries(
        (
          await pool.query<{ id: string; files: number | null }>(
            `SELECT "id", "legacy_knowledge_files" AS files FROM "workspaces" WHERE "org_id" = 'org_run_migrations' ORDER BY "id"`,
          )
        ).rows.map((row) => [row.id, row.files]),
      )

    await runMigrations({
      connectionString: databaseUrl,
      appRolePassword: undefined,
      roleName,
    })

    expect(await appliedMigrations()).toBe(migrationsBefore)
    const checkout = await pool.query<{ org_id: string | null }>(
      `SELECT "org_id" FROM "repository_checkouts" WHERE "id" = 'checkout_null_org'`,
    )
    expect(checkout.rows[0]?.org_id).toBe("org_run_migrations")
    expect(await legacyCounts()).toEqual({
      ws_run_migrations_legacy: 2,
      ws_run_migrations_new: null,
    })
    // A count that the hydrate wrote stays: the backfill fills only a gap.
    await pool.query(
      `UPDATE "workspaces" SET "legacy_knowledge_files" = 0 WHERE "id" = 'ws_run_migrations_legacy'`,
    )
    await runMigrations({
      connectionString: databaseUrl,
      appRolePassword: undefined,
      roleName,
    })
    expect(await legacyCounts()).toEqual({
      ws_run_migrations_legacy: 0,
      ws_run_migrations_new: null,
    })
    await readAsRole()
  })

  it("with a password, takes back the group and the rights of a role that the Neon API made", async () => {
    await admin.query(`CREATE ROLE "${apiGroupName}" NOLOGIN BYPASSRLS`)
    await admin.query(
      `CREATE ROLE "${apiRoleName}" LOGIN CREATEDB CREATEROLE IN ROLE "${apiGroupName}"`,
    )
    await expect(
      provisionAppRole(pool, undefined, apiRoleName),
    ).rejects.toThrow(/elevated attributes|is a member of/)

    await provisionAppRole(pool, password, apiRoleName)

    const role = await pool.query(
      `SELECT r.rolcreatedb, r.rolcreaterole, r.rolbypassrls,
              (SELECT count(*)::int FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS groups
       FROM pg_catalog.pg_roles r WHERE r.rolname = $1`,
      [apiRoleName],
    )
    expect(role.rows[0]).toEqual({
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      groups: 0,
    })
  })

  /** A fresh database and a role of its own, so that each run starts from nothing. */
  async function withFreshDatabase(
    name: string,
    run: (url: string, lockRole: string) => Promise<void>,
  ): Promise<void> {
    const freshDatabase = `${database}_${name}`
    const freshRole = `${roleName}_${name}`
    await admin.query(`CREATE DATABASE "${freshDatabase}"`)
    const url = new URL(databaseUrl)
    url.pathname = `/${freshDatabase}`
    try {
      await run(url.toString(), freshRole)
    } finally {
      await admin.query(
        `DROP DATABASE IF EXISTS "${freshDatabase}" WITH (FORCE)`,
      )
      await admin.query(`DROP ROLE IF EXISTS "${freshRole}"`)
    }
  }

  /** Hold ACCESS EXCLUSIVE on the table Drizzle reads first, in an open transaction. */
  async function holdDrizzleLock(url: string): Promise<pg.Client> {
    const holder = new pg.Client({ connectionString: url })
    await holder.connect()
    await holder.query(`CREATE SCHEMA "drizzle"`)
    await holder.query(
      `CREATE TABLE "drizzle"."__drizzle_migrations" (id serial primary key, hash text not null, created_at bigint)`,
    )
    await holder.query("BEGIN")
    await holder.query(
      `LOCK TABLE "drizzle"."__drizzle_migrations" IN ACCESS EXCLUSIVE MODE`,
    )
    return holder
  }

  it("fails with a clear message and the Postgres cause when a lock holds the migration on every try", async () => {
    await withFreshDatabase("lock", async (url, lockRole) => {
      const holder = await holdDrizzleLock(url)
      try {
        const error = await runMigrations({
          connectionString: url,
          appRolePassword: password,
          roleName: lockRole,
          drizzleLockRetry: {
            lockTimeoutMs: 200,
            tries: 2,
            baseDelayMs: 50,
            maxDelayMs: 50,
          },
        }).catch((caught: unknown) => caught)
        expect((error as Error).message).toMatch(
          /waited more than 200 ms for a database lock on each of 2 tries[\s\S]*End that session/,
        )
        expect(describeMigrateError(error)).toMatch(
          /Caused by: [\s\S]*SQLSTATE 55P03/,
        )
      } finally {
        await holder.end()
      }
    })
  })

  it("rolls back the migration on a lock timeout, retries, and applies it once when the lock goes away", async () => {
    const folder = mkdtempSync(join(tmpdir(), "migrations-retry-"))
    cpSync(migrationsFolder, folder, { recursive: true })
    // The first statement changes something. The second needs a lock on an app table.
    mkdirSync(join(folder, "29991231000000_retry_probe"))
    writeFileSync(
      join(folder, "29991231000000_retry_probe", "migration.sql"),
      `CREATE TABLE "retry_probe" ("id" integer);--> statement-breakpoint\nALTER TABLE "organizations" ADD COLUMN "retry_probe" text;`,
    )
    try {
      await withFreshDatabase("retry", async (url, lockRole) => {
        // The applied prefix: every real migration, none of the probe.
        await runMigrations({
          connectionString: url,
          appRolePassword: password,
          roleName: lockRole,
        })
        const reader = new pg.Client({ connectionString: url })
        await reader.connect()
        const holder = new pg.Client({ connectionString: url })
        await holder.connect()
        try {
          const journalRows = async () =>
            Number(
              (
                await reader.query(
                  `SELECT count(*) AS n FROM "drizzle"."__drizzle_migrations"`,
                )
              ).rows[0]?.n,
            )
          const probeTable = async () =>
            (
              await reader.query(
                `SELECT to_regclass('public.retry_probe') AS t`,
              )
            ).rows[0]?.t
          const before = await journalRows()
          await holder.query("BEGIN")
          await holder.query(`LOCK TABLE "organizations" IN ACCESS SHARE MODE`)

          const retries: number[] = []
          await runMigrations({
            connectionString: url,
            appRolePassword: undefined,
            roleName: lockRole,
            migrationsFolder: folder,
            drizzleLockRetry: {
              lockTimeoutMs: 200,
              tries: 10,
              baseDelayMs: 50,
              maxDelayMs: 50,
              // The first try timed out and rolled back. Look, then free the lock.
              onRetry: async ({ attempt }) => {
                retries.push(attempt)
                if (attempt !== 1) return
                expect(await probeTable()).toBeNull()
                expect(await journalRows()).toBe(before)
                await holder.query("ROLLBACK")
              },
            },
          })

          expect(retries).toEqual([1])
          expect(await probeTable()).not.toBeNull()
          expect(await journalRows()).toBe(before + 1)
          const column = await reader.query(
            `SELECT 1 FROM information_schema.columns WHERE table_name = 'organizations' AND column_name = 'retry_probe'`,
          )
          expect(column.rowCount).toBe(1)
        } finally {
          await holder.end()
          await reader.end()
        }
      })
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("does not retry an error that is not a lock timeout, and names the cause", async () => {
    await withFreshDatabase("nolock", async (url, lockRole) => {
      const setup = new pg.Client({ connectionString: url })
      await setup.connect()
      try {
        // A migrations table without the columns Drizzle reads: error 42703.
        await setup.query(`CREATE SCHEMA "drizzle"`)
        await setup.query(
          `CREATE TABLE "drizzle"."__drizzle_migrations" (id serial primary key)`,
        )
      } finally {
        await setup.end()
      }
      const started = Date.now()
      const error = await runMigrations({
        connectionString: url,
        appRolePassword: password,
        roleName: lockRole,
        drizzleLockRetry: {
          lockTimeoutMs: 200,
          tries: 10,
          baseDelayMs: 60_000,
          maxDelayMs: 60_000,
        },
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      // A retry would wait 60 s first.
      expect(Date.now() - started).toBeLessThan(30_000)
      expect(describeMigrateError(error)).toMatch(/SQLSTATE 42703/)
    })
  })
})
