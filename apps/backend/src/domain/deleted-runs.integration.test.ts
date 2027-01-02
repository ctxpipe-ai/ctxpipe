import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import { OpenWorkflow } from "openworkflow"
import type { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"

import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { repositories } from "../db/schema/repositories.js"
import { workspaces } from "../db/schema/workspaces.js"
import { enqueueWorkflow } from "../openworkflow/client.js"
import { enqueueKnowledgePurge } from "../openworkflow/enqueue-knowledge-purge.js"
import { enqueueRepositoryDeletionWorkflow } from "../openworkflow/enqueue-repository-deletion.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { connectOpenWorkflowBackend } from "../openworkflow/storable-backend.js"
import { knowledgeProjection } from "../openworkflow/workflows/knowledge-projection.js"
import { knowledgePurge } from "../openworkflow/workflows/knowledge-purge.js"
import { repositoryDeletion } from "../openworkflow/workflows/repository-deletion.js"
import { repositoryIndex } from "../openworkflow/workflows/repository-index.js"
import { workspaceTipCheck } from "../openworkflow/workflows/workspace-tip-check.js"
import { passHourAfterCancel, skipPurgeSleeps } from "../test/purge-sleeps.js"
import { deleteRunsNaming } from "./deleted-runs.js"

/*
 * The delete of one Workspace or of one repository deletes the workflow runs
 * that name it. Each run has the input of its real workflow.
 */

const CODESEARCH = "http://codesearch.deleted-runs.test"
const tomorrow = { availableAt: new Date(Date.now() + 86_400_000) }
const sha = "a".repeat(40)
// Its own tests prove what the purge of codesearch deletes.
const codesearch = setupServer(
  http.post(`${CODESEARCH}/:repositoryId/purge`, () => HttpResponse.json({})),
)

let backend: BackendPostgres
let worker: ReturnType<OpenWorkflow["newWorker"]>
let orgId: string
/** A Workspace that stays. */
let kept: string
/** The deleted Workspace or repository. */
let deleted: string

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required")
  vi.stubEnv("AUTH_SECRET", "ci-auth-secret-must-be-at-least-32-chars")
  vi.stubEnv("CLICKHOUSE_URL", "")
  vi.stubEnv("CODESEARCH_URL", CODESEARCH)
  codesearch.listen({ onUnhandledFrame: "error" })
  initDb(url)
  backend = await connectOpenWorkflowBackend(url, openWorkflowNamespaceId())
  const runner = new OpenWorkflow({ backend })
  runner.implementWorkflow(knowledgePurge.spec, knowledgePurge.fn)
  runner.implementWorkflow(repositoryDeletion.spec, repositoryDeletion.fn)
  worker = runner.newWorker({ concurrency: 2 })
  await worker.start()
})

afterAll(async () => {
  await worker?.stop()
  await backend?.stop()
  await closeDb()
  codesearch.close()
  vi.unstubAllEnvs()
})

beforeEach(async () => {
  orgId = `org_${randomUUID()}`
  kept = `ws_${randomUUID()}`
  deleted = `gone_${randomUUID()}`
  await getSystemDb()
    .insert(organizations)
    .values({ id: orgId, name: orgId, slug: orgId, createdAt: new Date() })
  await withOrgDbContext(orgId, (db) =>
    db.insert(workspaces).values({
      id: kept,
      orgId,
      slug: kept,
      displayName: kept,
      workspaceRepositoryUrl: `https://github.com/acme/${kept}`,
    }),
  )
  return async () => {
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${orgId}`,
    )
    for (const table of [workspaces, repositories])
      await withOrgDbContext(orgId, (db) =>
        db.delete(table).where(eq(table.orgId, orgId)),
      )
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  }
})

const setStatus = (run: string, status: string) =>
  getSystemDb().execute(sql`
    update openworkflow.workflow_runs set status = ${status}, finished_at = now()
    where id = ${run}`)

/** A step of the run with this output. Returns the id of the step. */
async function addStep(run: string, output: unknown): Promise<string> {
  const id = `step_${randomUUID()}`
  await getSystemDb().execute(sql`
    insert into openworkflow.step_attempts
      (namespace_id, id, workflow_run_id, step_name, kind, status, config, output, created_at, updated_at)
    values (${openWorkflowNamespaceId()}, ${id}, ${run}, 'a-step', 'function', 'completed', '{}',
      ${JSON.stringify(output)}::jsonb, now(), now())`)
  return id
}

const projection = async (workspaceId: string) =>
  (
    await enqueueWorkflow(
      knowledgeProjection.spec,
      { orgId, workspaceId },
      tomorrow,
    )
  ).workflowRun.id

const index = async (repositoryId: string) =>
  (
    await enqueueWorkflow(
      repositoryIndex.spec,
      { orgId, repositoryId, targetHash: sha },
      tomorrow,
    )
  ).workflowRun.id

/** A run of the whole organization: its input names no Workspace. */
const tipCheck = async () =>
  (await enqueueWorkflow(workspaceTipCheck.spec, { orgId }, tomorrow))
    .workflowRun.id

/** The runs of the organization, without the run of the delete itself. */
const runs = async () =>
  Object.fromEntries(
    (
      await getSystemDb().execute<{ id: string; status: string }>(sql`
        select id, status from openworkflow.workflow_runs
        where input->>'orgId' = ${orgId}
          and workflow_name not in ('knowledge-purge', 'repository-deletion')`)
    ).rows.map((run) => [run.id, run.status]),
  )

/** Waits until the one run of the delete ended, with a clock that runs fast. */
const deleteEnded = (workflow: string) =>
  vi.waitFor(
    async () => {
      await skipPurgeSleeps(orgId)
      const { rows } = await getSystemDb().execute<{ status: string }>(sql`
        select status from openworkflow.workflow_runs
        where input->>'orgId' = ${orgId} and workflow_name = ${workflow}`)
      expect(rows.map((run) => run.status)).toEqual(["completed"])
    },
    { timeout: 30_000, interval: 100 },
  )

it("the delete of a Workspace deletes each run that names it, and keeps the runs of another Workspace", async () => {
  const open = await projection(deleted)
  const ended = await projection(deleted)
  await addStep(ended, { workspaceId: deleted, text: "content" })
  await setStatus(ended, "completed")
  const ofOrg = await tipCheck()
  await addStep(ofOrg, { workspaces: [deleted] })
  await setStatus(ofOrg, "completed")

  const other = await projection(kept)
  const shared = await tipCheck()
  await addStep(shared, { workspaces: [deleted, kept] })
  await setStatus(shared, "completed")
  expect(Object.keys(await runs()).sort()).toEqual(
    [open, ended, ofOrg, other, shared].sort(),
  )

  await enqueueKnowledgePurge({ orgId, workspaceId: deleted })
  await deleteEnded("knowledge-purge")
  expect(await runs()).toEqual({ [other]: "pending", [shared]: "completed" })
})

it("the delete of a repository deletes each run that names it, and keeps the runs of another repository and of a Workspace", async () => {
  await withOrgDbContext(orgId, (db) =>
    db.insert(repositories).values({
      id: deleted,
      orgId,
      name: "acme/gone",
      gitUrl: `https://github.com/acme/${deleted}`,
    }),
  )
  await index(deleted)
  const ended = await index(deleted)
  await addStep(ended, { repositoryId: deleted, files: ["a.ts"] })
  await setStatus(ended, "completed")

  const other = await index(`repo_${randomUUID()}`)
  const ofWorkspace = await projection(kept)
  await addStep(ofWorkspace, { repositoryId: deleted })
  await setStatus(ofWorkspace, "completed")

  await enqueueRepositoryDeletionWorkflow(
    { orgId, repositoryId: deleted },
    { error: () => undefined },
  )
  await deleteEnded("repository-deletion")
  expect(await runs()).toEqual({
    [other]: "pending",
    [ofWorkspace]: "completed",
  })
})

it("a canceled run stays for one hour, and an open run of the organization ends by itself with its child", async () => {
  const scope = { orgId, id: deleted }
  const open = await projection(deleted)
  const parent = await tipCheck()
  const step = await addStep(parent, { workspaces: [deleted] })
  const child = await projection(deleted)
  await getSystemDb().execute(sql`
    update openworkflow.workflow_runs
    set parent_step_attempt_namespace_id = namespace_id, parent_step_attempt_id = ${step}
    where id = ${child}`)

  expect(await deleteRunsNaming(scope)).toBe(true)
  expect(await runs()).toEqual({
    [open]: "canceled",
    [parent]: "pending",
    [child]: "pending",
  })

  // The parent reads the result of the child, and then it ends.
  await setStatus(child, "completed")
  await passHourAfterCancel(orgId)
  expect(await deleteRunsNaming(scope)).toBe(true)
  expect(await runs()).toEqual({ [parent]: "pending", [child]: "completed" })
  await setStatus(parent, "completed")
  expect(await deleteRunsNaming(scope)).toBe(true)
  expect(await runs()).toEqual({})
  expect(await deleteRunsNaming(scope)).toBe(false)
})
