import { sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { asOwner } from "../test/as-owner.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "./client.js"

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

beforeAll(async () => {
  initDb(process.env.DATABASE_URL ?? "")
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
  await asOwner(`
    DELETE FROM openworkflow.step_attempts WHERE namespace_id = '${namespace}' AND workflow_run_id LIKE 'run_%${suffix}';
    DELETE FROM openworkflow.workflow_runs WHERE namespace_id = '${namespace}' AND id LIKE 'run_%${suffix}';
  `)
  await closeDb()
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

type PlanNode = {
  "Node Type": string
  "Relation Name"?: string
  "Actual Loops": number
  Plans?: PlanNode[]
}
const planNode: z.ZodType<PlanNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Relation Name": z.string().optional(),
    "Actual Loops": z.number(),
    Plans: z.array(planNode).optional(),
  }),
)

/** The reads of tables that ran: `<table>: <node type>`. */
function tableReads(plan: unknown): string[] {
  const reads: string[] = []
  const visit = (node: PlanNode) => {
    if (node["Relation Name"] && node["Actual Loops"] > 0)
      reads.push(`${node["Relation Name"]}: ${node["Node Type"]}`)
    for (const child of node.Plans ?? []) visit(child)
  }
  for (const root of z.array(z.object({ Plan: planNode })).parse(plan))
    visit(root.Plan)
  return reads
}

// The workers poll these tables all the time. A time limit would be flaky, so
// the test reads the plans: each read by an index, and no check of the run of
// an attempt for a worker.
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

  afterAll(async () => {
    await asOwner(`
      DELETE FROM openworkflow.step_attempts WHERE namespace_id = '${namespace}_plan';
      DELETE FROM openworkflow.workflow_runs WHERE namespace_id = '${namespace}_plan';
    `)
  })

  it.each([
    [
      "the claim of the next run",
      sql`select id from openworkflow.workflow_runs
        where namespace_id = ${`${namespace}_plan`} and status in ('pending', 'running', 'sleeping') and available_at <= now()
        order by available_at, created_at limit 1 for update skip locked`,
      "workflow_runs",
    ],
    [
      "the step attempts of a run",
      sql`select * from openworkflow.step_attempts
        where namespace_id = ${`${namespace}_plan`} and workflow_run_id = ${`${loaded}7`}
        order by created_at, step_index nulls first, id limit 101`,
      "step_attempts",
    ],
  ])("%s reads one table, by an index", async (_, query, table) => {
    const reads = await getSystemDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE ctxpipe_app`)
      const explained = await tx.execute<{ "QUERY PLAN": unknown }>(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
      )
      return tableReads(explained.rows[0]?.["QUERY PLAN"])
    })
    expect(reads).toEqual([
      expect.stringMatching(`^${table}: (?:Index|Bitmap Heap) Scan$`),
    ])
  })
})
