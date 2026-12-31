import type { Pool, PoolClient } from "pg"

import { CONSOLE_ROLE_NAME } from "./provision-console-role.js"

/** Only these jobs, which the worker runs (openworkflow/workflows/admin.ts). */
const ADMIN_RUN = `"workflow_name" LIKE 'admin.%'`

const ORG = "current_setting('app.organization_id', true)"
/** A worker or a maintenance job: `SET LOCAL` leaves '' after its transaction. */
const NO_ORG = `coalesce(${ORG}, '') = ''`

/**
 * Row-level security on the job history of OpenWorkflow. A transaction of an
 * organization (`withOrgDbContext`) reads and writes only the runs whose input
 * names it, and only their step attempts. A transaction with no organization
 * keeps every row: a worker takes the runs of all organizations.
 *
 * OpenWorkflow owns the tables, so the policies are here and not in the
 * Drizzle schema. Runs as the table owner, after the OpenWorkflow migrations.
 * A policy takes a lock that stops the worker, so each is made only when it is
 * missing, in a transaction for its table. To change one, make it under a new
 * name and drop the old one in the same transaction: Postgres joins permissive
 * policies with OR, so an old one that stays keeps its effect.
 */
export async function provisionJobHistoryPolicies(pool: Pool): Promise<void> {
  await inTransaction(pool, async (client) => {
    // Restrictive: it limits what the permissive console policy lets through.
    await createOrgPolicy(
      client,
      "workflow_runs",
      "RESTRICTIVE",
      `"input"->>'orgId' = ${ORG}`,
    )
    // With row-level security on, a table needs a permissive policy too. This
    // one names no role, so a database without the console role has it as well.
    await limitConsoleRuns(client)
  })
  await inTransaction(pool, async (client) => {
    await createOrgPolicy(
      client,
      "step_attempts",
      "PERMISSIVE",
      // The policy of the runs applies to this read.
      `EXISTS (
         SELECT 1 FROM openworkflow.workflow_runs run
         WHERE run."namespace_id" = step_attempts."namespace_id"
           AND run."id" = step_attempts."workflow_run_id")`,
    )
    await enableRowSecurity(client, "openworkflow.step_attempts")
  })
}

async function createOrgPolicy(
  client: PoolClient,
  table: "workflow_runs" | "step_attempts",
  kind: "PERMISSIVE" | "RESTRICTIVE",
  ofOrg: string,
): Promise<void> {
  const existing = await client.query(
    "SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'openworkflow' AND tablename = $1 AND policyname = 'org_runs_only'",
    [table],
  )
  if (existing.rowCount === 0)
    await client.query(
      `CREATE POLICY org_runs_only ON openworkflow.${table}
       AS ${kind} FOR ALL TO PUBLIC
       USING (${NO_ORG} OR ${ofOrg})`,
    )
}

/**
 * One policy for every role, so that it names no role: a dump and restore of
 * the database (`copy-database.ts`) needs no role. The console reads only
 * admin runs, and inserts only a new one: no worker, no parent, no attempt
 * yet. For every other role it keeps every row; `org_runs_only` limits a
 * transaction of an organization.
 */
async function limitConsoleRuns(client: PoolClient): Promise<void> {
  const existing = await client.query(
    "SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'openworkflow' AND tablename = 'workflow_runs' AND policyname = 'console_admin_runs_only'",
  )
  const notConsole = `current_user <> '${CONSOLE_ROLE_NAME}'`
  if (existing.rowCount === 0)
    await client.query(
      `CREATE POLICY console_admin_runs_only ON openworkflow.workflow_runs
       AS PERMISSIVE FOR ALL TO PUBLIC
       USING (${notConsole} OR ${ADMIN_RUN})
       WITH CHECK (${notConsole} OR (${ADMIN_RUN} AND "status" = 'pending' AND "attempts" = 0 AND "worker_id" IS NULL AND "parent_step_attempt_id" IS NULL))`,
    )
  await enableRowSecurity(client, "openworkflow.workflow_runs")
}

/** ENABLE takes a lock on the table, so it runs only when it is off. */
async function enableRowSecurity(
  client: PoolClient,
  table: string,
): Promise<void> {
  const rls = await client.query<{ on: boolean }>(
    "SELECT relrowsecurity AS on FROM pg_catalog.pg_class WHERE oid = $1::regclass",
    [table],
  )
  if (!rls.rows[0]?.on)
    await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
}

async function inTransaction(
  pool: Pool,
  work: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await work(client)
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
