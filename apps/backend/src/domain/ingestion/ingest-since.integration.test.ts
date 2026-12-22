import { sql } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { closeDb, getSystemDb, initDb } from "../../db/client.js"
import { generateObjectId } from "../../lib/id.js"
import { closeOpenWorkflowClient } from "../../openworkflow/client.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { findIngestBase } from "./ingest-since.js"
import { packRoots } from "./ingestion-plan.js"
import { INGESTION_V2_WORKFLOW_NAME } from "./ingestion-run.js"

/*
 * The base of a push run (CTX-2110) in real Postgres: ingestion v2 runs in
 * `openworkflow.workflow_runs`, with the outputs that earlier runs wrote. No
 * worker runs them; the test sets their status and output.
 */

vi.hoisted(() => {
  process.env.OPENWORKFLOW_NAMESPACE_ID = `test-ingest-since-${Math.random().toString(36).slice(2, 10)}`
})

let backend: BackendPostgres
let runner: OpenWorkflow

beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error("DATABASE_URL is required for this test")
  initDb(databaseUrl)
  backend = await BackendPostgres.connect(databaseUrl, {
    runMigrations: false,
    namespaceId: openWorkflowNamespaceId(),
  })
  runner = new OpenWorkflow({ backend })
})

afterAll(async () => {
  await backend?.stop()
  await closeOpenWorkflowClient()
  await closeDb()
})

describe("findIngestBase", () => {
  const orgId = generateObjectId("org")
  const workspaceId = generateObjectId("ws")
  const url = "https://github.com/acme/ky"
  const spec = {
    name: INGESTION_V2_WORKFLOW_NAME,
    schema: z.object({ orgId: z.string() }).passthrough(),
  }
  let at = Date.parse("2026-12-12T00:00:00.000Z")
  /** A finished run of the source with the Workspace entry `entry`. */
  async function finished(entry: Record<string, unknown>): Promise<string> {
    const handle = await runner.runWorkflow(spec, {
      orgId,
      shadow: false,
      source: { kind: "github", url, githubConnectionId: "con_fixture" },
      sha: "b".repeat(40),
      authorTime: new Date().toISOString(),
    })
    const id = handle.workflowRun.id
    at += 60_000
    const output = { status: "done", workspaces: [{ workspaceId, ...entry }] }
    await getSystemDb().execute(sql`
      update openworkflow.workflow_runs
      set status = 'completed', output = ${JSON.stringify(output)}::jsonb,
        created_at = ${new Date(at).toISOString()}
      where namespace_id = ${openWorkflowNamespaceId()} and id = ${id}
    `)
    return id
  }
  const current = {
    generation: 3,
    version: "ingest-0000000000000000",
    partialRoots: [],
    partialSkills: [],
  }
  const find = (runId: string) =>
    findIngestBase({
      orgId,
      runId,
      sourceUrl: url,
      destinations: [{ workspaceId, generation: 3 }],
      version: current.version,
    })

  it("finds the roots of a base run whose discovery waited for a sandbox", async () => {
    const base = await finished({ published: "c".repeat(40), current })
    const roots = [{ path: "services/a", manifests: [], evidence: [] }]
    for (const [name, output] of [
      ["discover-roots", { sandboxSlotsFull: true }],
      ["discover-roots:wait-1", { roots: packRoots(roots) }],
    ] as const)
      await getSystemDb().execute(sql`
        insert into openworkflow.step_attempts
          (namespace_id, id, workflow_run_id, step_name, kind, status, config,
           output, started_at, created_at, updated_at)
        values
          (${openWorkflowNamespaceId()}, ${`${base}-${name}`}, ${base}, ${name},
           'function', 'completed', '{}'::jsonb,
           ${JSON.stringify(output)}::jsonb, now(), now(), now())
      `)
    expect(await find(await finished({}))).toMatchObject({
      runId: base,
      roots: new Set(["services/a"]),
    })
  })

  it("stops at a later run that published with no current record, and needs the same generation and version", async () => {
    // A run that brought the Workspace up to date. It has no root list here,
    // so the search that reaches it ends with `no_roots`.
    await finished({ published: "c".repeat(40), current })
    expect(await find(await finished({}))).toEqual({ none: "no_roots" })
    // A later run committed but withheld a file: it has no `current`, and
    // the older run is no base.
    await finished({ published: "d".repeat(40), withheld: [{ path: "x" }] })
    expect(await find(await finished({}))).toEqual({ none: "no_base" })
    // A run at another binding generation or version is no base either.
    await finished({ published: null, current: { ...current, generation: 2 } })
    expect(await find(await finished({}))).toEqual({ none: "no_base" })
    await finished({
      published: null,
      current: { ...current, version: "ingest-1111111111111111" },
    })
    expect(await find(await finished({}))).toEqual({ none: "no_base" })
  })
})
