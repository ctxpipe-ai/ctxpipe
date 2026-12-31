import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"

import { ownerUrlForMigrate } from "./owner-migrate-url.js"
import { provisionJobHistoryPolicies } from "./provision-job-history-policies.js"

const database = `ctxpipe_test_job_policies_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
let admin: pg.Client
let pool: pg.Pool

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  const url = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
  admin = new pg.Client({ connectionString: url.toString() })
  await admin.connect()
  await admin.query(`CREATE DATABASE "${database}"`)
  url.pathname = `/${database}`
  pool = new pg.Pool({ connectionString: url.toString() })
  pool.on("error", (error) => console.warn("Pool error at teardown", error))
  await pool.query(`
    CREATE SCHEMA openworkflow;
    CREATE TABLE openworkflow.workflow_runs (namespace_id text, id text, workflow_name text, status text, input jsonb, attempts int, worker_id text, parent_step_attempt_id text);
    CREATE TABLE openworkflow.step_attempts (namespace_id text, id text, workflow_run_id text);
    INSERT INTO openworkflow.workflow_runs (id, workflow_name, status, input) VALUES
      ('run_org', 'repository-index', 'running', '{"orgId":"org_secret_name"}'),
      ('run_system', 'codesearch-checkout-gc', 'pending', '{"hour":"1"}'),
      ('run_admin', 'admin.ban-user', 'pending', '{}'),
      ('run_ended', 'repository-index', 'completed', '{}');
  `)
})

afterAll(async () => {
  await pool?.end()
  await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
  await admin?.end()
})

async function secured() {
  const policies = await pool.query<{ name: string }>(
    "SELECT tablename || ':' || policyname AS name FROM pg_policies ORDER BY 1",
  )
  const tables = await pool.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relrowsecurity ORDER BY 1",
  )
  return {
    policies: policies.rows.map((row) => row.name),
    tables: tables.rows.map((row) => row.name),
  }
}

it.each(["pending", "running", "sleeping"])(
  "stops at a %s run that names no organization, and makes no policy",
  async (status) => {
    await pool.query(
      `INSERT INTO openworkflow.workflow_runs (id, workflow_name, status, input) VALUES ('run_no_org', 'repository-index', $1, '{"url":"https://private.example"}')`,
      [status],
    )
    const error = await provisionJobHistoryPolicies(pool).then(
      () => undefined,
      (reason: Error) => reason,
    )
    expect(error?.message).toContain(
      "The open workflow run run_no_org (repository-index) names no organization.",
    )
    expect(error?.message).not.toContain("private.example")
    expect(await secured()).toEqual({ policies: [], tables: [] })
    await pool.query(
      "DELETE FROM openworkflow.workflow_runs WHERE id = 'run_no_org'",
    )
  },
)

it("stops at such a run that comes in while migrate waits for the lock", async () => {
  const backend = await pool.connect()
  let provisioned: Promise<unknown> | undefined
  try {
    await backend.query("BEGIN")
    await backend.query(
      "INSERT INTO openworkflow.workflow_runs (id, workflow_name, status, input) VALUES ('run_late', 'repository-index', 'pending', '{}')",
    )
    provisioned = provisionJobHistoryPolicies(pool).then(
      () => "made the policies",
      (error: Error) => error.message,
    )
    await expect
      .poll(async () => {
        const waiting = await admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'",
          [database],
        )
        return waiting.rowCount
      })
      .toBe(1)
    await backend.query("COMMIT")
  } finally {
    backend.release()
  }
  expect(await provisioned).toContain("run_late (repository-index)")
  expect(await secured()).toEqual({ policies: [], tables: [] })
  await pool.query(
    "DELETE FROM openworkflow.workflow_runs WHERE id = 'run_late'",
  )
})

it("makes the policies when each open run names an organization or is a system-wide job, and a second migrate changes nothing", async () => {
  const expected = {
    policies: [
      "step_attempts:org_runs_only",
      "workflow_runs:console_admin_runs_only",
      "workflow_runs:org_runs_only",
    ],
    tables: ["step_attempts", "workflow_runs"],
  }
  await provisionJobHistoryPolicies(pool)
  expect(await secured()).toEqual(expected)
  await provisionJobHistoryPolicies(pool)
  expect(await secured()).toEqual(expected)
})
