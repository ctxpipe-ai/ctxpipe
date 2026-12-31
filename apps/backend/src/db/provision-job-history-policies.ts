import type { Pool, PoolClient } from "pg"

import {
  enableRowSecurity,
  limitConsoleRuns,
} from "./provision-console-role.js"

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
 * missing, in a transaction for its table. To change one, give it a new name.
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
