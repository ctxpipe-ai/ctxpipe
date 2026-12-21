import { sql } from "drizzle-orm"
import { defineWorkflow, OpenWorkflow } from "openworkflow"
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest"

import { closeDb, getSystemDb, initDb } from "../db/client.js"
import { openWorkflowNamespaceId } from "./namespace.js"
import { connectOpenWorkflowBackend } from "./storable-backend.js"

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  initDb(process.env.DATABASE_URL)
})

afterAll(async () => {
  await closeDb()
})

// patches/openworkflow removes the schedule loop of the worker: it sent a
// transaction each second, and ctxpipe has no OpenWorkflow schedule
// (CTX-2129).
it("a worker runs the queue and starts no OpenWorkflow schedule", async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required")
  // The test setup gives this file its own namespace, and cleans its runs.
  const namespaceId = openWorkflowNamespaceId()
  const backend = await connectOpenWorkflowBackend(url)
  const ow = new OpenWorkflow({ backend })
  const noop = defineWorkflow({ name: "noop" }, async () => "done")
  ow.implementWorkflow(noop.spec, noop.fn)
  const worker = ow.newWorker({ concurrency: 1 })
  onTestFinished(async () => {
    await worker.stop()
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_schedules where namespace_id = ${namespaceId}`,
    )
    await backend.stop()
  })
  await getSystemDb().execute(sql`
    insert into openworkflow.workflow_schedules
      (namespace_id, id, workflow_name, cron, timezone, next_run_at, created_at, updated_at)
    values (${namespaceId}, 'due', 'noop', '* * * * *', 'UTC',
      '2026-01-01T00:00:00Z', now(), now())
  `)
  const run = await ow.runWorkflow(noop.spec)
  await worker.start()

  // The schedule loop moved the due schedules on when the worker started,
  // before the worker could end a run.
  expect(await run.result()).toBe("done")
  const { rows } = await getSystemDb().execute(
    sql`select next_run_at = '2026-01-01T00:00:00Z' as untouched
      from openworkflow.workflow_schedules where namespace_id = ${namespaceId}`,
  )
  expect(rows).toEqual([{ untouched: true }])
})
