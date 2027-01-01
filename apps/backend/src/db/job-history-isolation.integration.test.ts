import { sql } from "drizzle-orm"
import { BackendPostgres } from "openworkflow/postgres"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { asOwner } from "../test/as-owner.js"
import { planNodes } from "../test/plan-nodes.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "./client.js"
// Imported here so that a change of the policies always selects this test. The
// selector keeps a test that imports a changed file and runs its changed lines:
// the migrate of `resetTestDatabase` runs them in this process.
import "./provision-job-history-policies.js"
import { dropTestDatabase, resetTestDatabase } from "./test-database.js"

const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
const namespace = openWorkflowNamespaceId()
const orgA = `org_jobs_a_${suffix}`
const orgB = `org_jobs_b_${suffix}`
const runOf = (org: string) => `run_${org}`
const stepOf = (org: string) => `step_${org}`
/** A maintenance job: its input names no organization. */
const maintenance = `run_maintenance_${suffix}`

const ids = (result: { rows: { id: string }[] }) =>
  result.rows.map((row) => row.id).sort()

const allRuns = sql`select id from openworkflow.workflow_runs where namespace_id = ${namespace}`
const allSteps = sql`select id from openworkflow.step_attempts where namespace_id = ${namespace}`

/** A new database, with the policies of this checkout. */
let databaseUrl: string

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  const url = new URL(process.env.DATABASE_URL)
  url.pathname = `/ctxpipe_test_jobs_${suffix}`
  databaseUrl = url.toString()
  // `asOwner` and the polls read it.
  vi.stubEnv("DATABASE_URL", databaseUrl)
  await resetTestDatabase(databaseUrl)
  initDb(databaseUrl)
  await asOwner(`
    INSERT INTO openworkflow.workflow_runs
      (namespace_id, id, workflow_name, status, config, input, attempts, created_at, updated_at)
    VALUES
      ('${namespace}', '${runOf(orgA)}', 'job-history-test', 'completed', '{}', '{"orgId":"${orgA}"}', 1, now(), now()),
      ('${namespace}', '${runOf(orgB)}', 'job-history-test', 'completed', '{}', '{"orgId":"${orgB}"}', 1, now(), now()),
      ('${namespace}', '${maintenance}', 'job-history-test', 'completed', '{}', '{}', 1, now(), now());
    INSERT INTO openworkflow.step_attempts
      (namespace_id, id, workflow_run_id, step_name, kind, status, config, context, output, created_at, updated_at)
    VALUES
      ('${namespace}', '${stepOf(orgA)}', '${runOf(orgA)}', 'read', 'function', 'completed', '{}', '{}', '"a"', now(), now()),
      ('${namespace}', '${stepOf(orgB)}', '${runOf(orgB)}', 'read', 'function', 'completed', '{}', '{}', '"b"', now(), now()),
      ('${namespace}', 'step_${maintenance}', '${maintenance}', 'read', 'function', 'completed', '{}', '{}', null, now(), now());
  `)
})

afterAll(async () => {
  await closeDb()
  if (databaseUrl) await dropTestDatabase(databaseUrl)
  vi.unstubAllEnvs()
})

describe("the job history under row-level security", () => {
  it("a transaction of an organization reads only its own runs and step attempts", async () => {
    await withOrgDbContext(orgA, async (db) => {
      expect(ids(await db.execute<{ id: string }>(allRuns))).toEqual([
        runOf(orgA),
      ])
      expect(ids(await db.execute<{ id: string }>(allSteps))).toEqual([
        stepOf(orgA),
      ])
      // Also when the query names a run or an attempt of the other one.
      for (const named of [
        sql`select id from openworkflow.workflow_runs where id = ${runOf(orgB)}`,
        sql`select id from openworkflow.step_attempts where workflow_run_id = ${runOf(orgB)}`,
      ])
        expect((await db.execute(named)).rows).toEqual([])
    })
  })

  it("a transaction of an organization changes and deletes no row of another", async () => {
    await withOrgDbContext(orgA, async (db) => {
      for (const write of [
        sql`update openworkflow.workflow_runs set status = 'failed' where id = ${runOf(orgB)} returning id`,
        sql`update openworkflow.step_attempts set status = 'failed' where id = ${stepOf(orgB)} returning id`,
        sql`delete from openworkflow.step_attempts where id = ${stepOf(orgB)} returning id`,
        sql`delete from openworkflow.workflow_runs where id = ${runOf(orgB)} returning id`,
      ])
        expect((await db.execute(write)).rows).toEqual([])
    })
  })

  it.each([
    [
      "a run",
      sql`insert into openworkflow.workflow_runs (namespace_id, id, workflow_name, status, config, input, attempts, created_at, updated_at)
        values (${namespace}, ${`run_new_${suffix}`}, 'job-history-test', 'completed', '{}', ${JSON.stringify({ orgId: orgB })}::jsonb, 1, now(), now())`,
    ],
    [
      "a step attempt",
      sql`insert into openworkflow.step_attempts (namespace_id, id, workflow_run_id, step_name, kind, status, config, context, created_at, updated_at)
        values (${namespace}, ${`step_new_${suffix}`}, ${runOf(orgB)}, 'read', 'function', 'completed', '{}', '{}', now(), now())`,
    ],
  ])(
    "a transaction of an organization cannot add %s to another",
    async (_, insert) => {
      await expect(
        withOrgDbContext(orgA, (db) => db.execute(insert)),
      ).rejects.toMatchObject({ cause: { code: "42501" } })
    },
  )

  it("a worker keeps every run and step attempt, also on a connection that an organization used", async () => {
    // `SET LOCAL` leaves an empty value on the connection.
    await getSystemDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.organization_id', '', true)`)
      expect(ids(await tx.execute<{ id: string }>(allRuns))).toHaveLength(3)
    })
    expect(
      ids(await getSystemDb().execute<{ id: string }>(allRuns)),
    ).toHaveLength(3)
    expect(
      ids(await getSystemDb().execute<{ id: string }>(allSteps)),
    ).toHaveLength(3)
  })
})

// The workers poll these tables all the time. A time limit would be flaky, so
// the test explains the SQL that OpenWorkflow sends: each read by an index, and
// no check of the run of an attempt for a worker. Sequential scans are off, so
// that one stays only when no index can serve the read.
describe("the plans of the workers' polls", () => {
  const loaded = `run_plan_${suffix}_`

  beforeAll(async () => {
    await asOwner(`
      INSERT INTO openworkflow.workflow_runs
        (namespace_id, id, workflow_name, status, config, input, attempts, available_at, created_at, updated_at)
      SELECT '${namespace}_plan', '${loaded}' || g, 'job-history-test',
        CASE WHEN g > 4950 THEN 'pending' ELSE 'completed' END, '{}',
        jsonb_build_object('orgId', 'org_' || g % 20), 1, now(), now(), now()
      FROM generate_series(1, 5000) g;
      INSERT INTO openworkflow.step_attempts
        (namespace_id, id, workflow_run_id, step_name, kind, status, config, context, created_at, updated_at)
      SELECT '${namespace}_plan', 'step_' || s || '_${loaded}' || g, '${loaded}' || g, 'step-' || s, 'function', 'completed', '{}', '{}', now(), now()
      FROM generate_series(1, 5000) g, generate_series(1, 4) s;
      ANALYZE openworkflow.workflow_runs;
      ANALYZE openworkflow.step_attempts;
    `)
  })

  /** The tables that a poll of the backend reads, and how, as the app role. */
  async function readsOf(
    poll: (backend: BackendPostgres) => Promise<unknown>,
  ): Promise<string[]> {
    const sent: { query: string; params: unknown[] }[] = []
    const pool = postgres(process.env.DATABASE_URL ?? "", {
      max: 1,
      debug: (_connection, query, params) => sent.push({ query, params }),
    })
    try {
      await poll(
        BackendPostgres.fromPool(pool, { namespaceId: `${namespace}_plan` }),
      )
      const polls = sent.filter(({ query }) => query.includes("openworkflow"))
      const [first, ...others] = polls
      if (!first || others.length > 0)
        throw new Error(`expected one query, got ${polls.length}`)
      const plan = await pool.begin(async (tx) => {
        await tx`SET LOCAL ROLE ctxpipe_app`
        await tx`SET LOCAL enable_seqscan = off`
        const [explained] = await tx.unsafe(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${first.query}`,
          first.params as string[],
        )
        return explained?.["QUERY PLAN"]
      })
      return planNodes(plan)
        .filter((node) => node["Relation Name"] && node["Actual Loops"])
        .filter((node) => node["Node Type"] !== "ModifyTable")
        .map((node) => `${node["Relation Name"]}: ${node["Node Type"]}`)
    } finally {
      await pool.end()
    }
  }

  it("the claim of the next run reads the runs by an index only", async () => {
    const reads = await readsOf((backend) =>
      backend.claimWorkflowRun({ workerId: "worker", leaseDurationMs: 1000 }),
    )
    // The expired runs, the runs of each organization now, the candidate, and
    // the claimed run.
    expect(reads).toHaveLength(4)
    for (const read of reads)
      expect(read).toMatch(/^workflow_runs: (?:Index|Bitmap Heap) Scan$/)
  })

  it("the step attempts of a run are read by an index, with no read of the run", async () => {
    const reads = await readsOf((backend) =>
      backend.listStepAttempts({ workflowRunId: `${loaded}7` }),
    )
    expect(reads).toEqual([
      expect.stringMatching(/^step_attempts: (?:Index|Bitmap Heap) Scan$/),
    ])
  })
})
