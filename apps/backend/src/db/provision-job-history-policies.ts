import type { Pool, PoolClient } from "pg"

import { CONSOLE_ROLE_NAME } from "./provision-console-role.js"

/** Only these jobs, which the worker runs (openworkflow/workflows/admin.ts). */
const ADMIN_RUN = `"workflow_name" LIKE 'admin.%'`

/**
 * The jobs of the whole installation: their input names no organization, and
 * no transaction of an organization reads them. Each other workflow requires
 * `orgId` (`workflow-org-input.test.ts`). The jobs `admin.*` belong here too.
 */
export const SYSTEM_WORKFLOWS: readonly string[] = [
  "codesearch-checkout-gc",
  "docker-sandbox-host-prune",
  "workspace-sources-daily-sync",
  "workspace-tip-check-schedule",
  // Retired: a stub ends a run that an earlier release queued.
  "github-ensure-pr-mirror",
  "github-sync-content",
  "sync-github-repositories",
  "workspace-write-migration-export",
]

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
 *
 * The first time, it stops with no policy when an open run names no
 * organization ({@link refuseOpenRunWithoutOrg}).
 */
export async function provisionJobHistoryPolicies(pool: Pool): Promise<void> {
  await inTransaction(pool, async (client) => {
    if (!(await hasPolicy(client, "workflow_runs", "org_runs_only"))) {
      // Restrictive: it limits what the permissive console policy lets through.
      await createOrgPolicy(
        client,
        "workflow_runs",
        "RESTRICTIVE",
        `"input"->>'orgId' = ${ORG}`,
      )
      // The new policy holds the lock of the table, so no run comes in after
      // this check. An error rolls the policy back.
      await refuseOpenRunWithoutOrg(client)
    }
    // With row-level security on, a table needs a permissive policy too. This
    // one names no role, so a database without the console role has it as well.
    await limitConsoleRuns(client)
  })
  await inTransaction(pool, async (client) => {
    if (!(await hasPolicy(client, "step_attempts", "org_runs_only")))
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

/**
 * The merge lease and the clean-up of code checkouts look up open runs in the
 * transaction of an organization. The policy hides a run that names none, so
 * such a run would not count there. Each version of these workflows requires
 * `orgId`, so none is expected. The message names the run and its workflow,
 * and nothing of its input.
 */
async function refuseOpenRunWithoutOrg(client: PoolClient): Promise<void> {
  const found = await client.query<{ id: string; workflow_name: string }>(
    `SELECT "id", "workflow_name" FROM openworkflow.workflow_runs
     WHERE "status" IN ('pending', 'running', 'sleeping')
       AND coalesce("input"->>'orgId', '') = ''
       AND NOT (${ADMIN_RUN}) AND "workflow_name" <> ALL ($1)
     LIMIT 1`,
    [SYSTEM_WORKFLOWS],
  )
  const run = found.rows[0]
  if (run)
    throw new Error(
      `[migrate] The open workflow run ${run.id} (${run.workflow_name}) names no organization. Let it end or cancel it, then run migrate again. The running version continues to work until then. See https://docs.ctxpipe.ai/docs/self-hosting/operations.`,
    )
}

async function hasPolicy(
  client: PoolClient,
  table: "workflow_runs" | "step_attempts",
  policy: string,
): Promise<boolean> {
  const existing = await client.query(
    "SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'openworkflow' AND tablename = $1 AND policyname = $2",
    [table, policy],
  )
  return existing.rowCount !== 0
}

async function createOrgPolicy(
  client: PoolClient,
  table: "workflow_runs" | "step_attempts",
  kind: "PERMISSIVE" | "RESTRICTIVE",
  ofOrg: string,
): Promise<void> {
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
  const notConsole = `current_user <> '${CONSOLE_ROLE_NAME}'`
  if (!(await hasPolicy(client, "workflow_runs", "console_admin_runs_only")))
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
