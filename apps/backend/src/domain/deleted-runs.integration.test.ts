import { randomUUID } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { http, HttpResponse } from "msw"
import { OpenWorkflow } from "openworkflow"
import type { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"

import { useMswServer } from "../../test/msw.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { repositories } from "../db/schema/repositories.js"
import { workspaces } from "../db/schema/workspaces.js"
import { ow } from "../openworkflow/client.js"
import { enqueueKnowledgePurge } from "../openworkflow/enqueue-knowledge-purge.js"
import { enqueueRepositoryDeletionWorkflow } from "../openworkflow/enqueue-repository-deletion.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { connectOpenWorkflowBackend } from "../openworkflow/storable-backend.js"
import { knowledgeProjection } from "../openworkflow/workflows/knowledge-projection.js"
import { knowledgePurge } from "../openworkflow/workflows/knowledge-purge.js"
import { repositoryDeletion } from "../openworkflow/workflows/repository-deletion.js"
import { repositoryIndex } from "../openworkflow/workflows/repository-index.js"
import { workspaceUpgradeScan } from "../openworkflow/workflows/workspace-upgrade-scan.js"
import { passHourAfterCancel, skipPurgeSleeps } from "../test/purge-sleeps.js"
import { deleteRunsNaming } from "./deleted-runs.js"
import {
  INGESTION_V2_WORKFLOW_NAME,
  ingestionV2InputSchema,
} from "./ingestion/ingestion-run.js"

/*
 * The delete of one Workspace or of one repository deletes the workflow runs
 * that name it. Each run has the input of its real workflow, and the names and
 * outputs of its real steps.
 */

const CODESEARCH = "http://codesearch.deleted-runs.test"
const tomorrow = { availableAt: new Date(Date.now() + 86_400_000) }
const sha = "a".repeat(40)
// Its own tests prove what the purge of codesearch deletes.
useMswServer(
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

const end = (run: string, status = "completed") =>
  getSystemDb().execute(sql`
    update openworkflow.workflow_runs set status = ${status}, finished_at = now()
    where id = ${run}`)

/** A step of the run with this output. Returns the id of the step. */
async function addStep(
  run: string,
  name: string,
  output: unknown,
): Promise<string> {
  const id = `step_${randomUUID()}`
  await getSystemDb().execute(sql`
    insert into openworkflow.step_attempts
      (namespace_id, id, workflow_run_id, step_name, kind, status, config, output, created_at, updated_at)
    values (${openWorkflowNamespaceId()}, ${id}, ${run}, ${name}, 'function', 'completed', '{}',
      ${JSON.stringify(output)}::jsonb, now(), now())`)
  return id
}

async function projection(workspaceId: string): Promise<string> {
  const { workflowRun } = await ow.runWorkflow(
    knowledgeProjection.spec,
    { orgId, workspaceId },
    tomorrow,
  )
  await addStep(workflowRun.id, "find-organization", true)
  await addStep(workflowRun.id, "project-knowledge-plane", {
    tip: sha,
    isDefault: true,
    summary: { mode: "full" },
    others: [],
  })
  return workflowRun.id
}

async function index(
  repositoryId: string,
  changedPaths = ["src/a.ts"],
): Promise<string> {
  const { workflowRun } = await ow.runWorkflow(
    repositoryIndex.spec,
    { orgId, repositoryId, targetHash: sha },
    tomorrow,
  )
  await addStep(workflowRun.id, "clone-checkout", {
    targetHash: sha,
    ingestMode: "incremental",
    changedPaths,
    deletedPaths: [],
    renames: [],
  })
  return workflowRun.id
}

/** A scan of the whole organization: only its step names the Workspaces. */
async function scan(workspaceIds: string[]): Promise<string> {
  const { workflowRun } = await ow.runWorkflow(
    workspaceUpgradeScan.spec,
    { orgId, release: "1", trigger: randomUUID() },
    tomorrow,
  )
  await addStep(workflowRun.id, "scan", {
    workspaces: workspaceIds.map((workspaceId) => ({
      workspaceId,
      kind: "current",
    })),
    reingest: [],
    automatic: [],
  })
  return workflowRun.id
}

/** A push run of ingestion v2: only its step names its Workspaces. */
async function ingestion(
  workspaceIds: string[],
  repositoryId: string,
): Promise<string> {
  const { workflowRun } = await ow.runWorkflow(
    { name: INGESTION_V2_WORKFLOW_NAME },
    ingestionV2InputSchema.parse({
      orgId,
      shadow: false,
      source: { kind: "git", url: "https://example.com/acme/shop.git" },
      sha,
      authorTime: "2026-01-01T00:00:00.000Z",
    }),
    tomorrow,
  )
  await addStep(workflowRun.id, "resolve", {
    sourceRepositoryId: repositoryId,
    destinations: workspaceIds.map((workspaceId) => ({
      workspaceId,
      url: `https://github.com/acme/${workspaceId}`,
      repositoryId: null,
    })),
    needsUpgrade: [],
  })
  return workflowRun.id
}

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

/** The runs whose row or step has the id in its text, without the delete. */
const runsWithId = async () =>
  (
    await getSystemDb().execute<{ id: string }>(sql`
      select run.id from openworkflow.workflow_runs run
      left join openworkflow.step_attempts step
        on step.namespace_id = run.namespace_id and step.workflow_run_id = run.id
      where run.workflow_name not in ('knowledge-purge', 'repository-deletion')
        and strpos(concat(to_jsonb(run), to_jsonb(step)), ${deleted}) > 0
      group by run.id`)
  ).rows.map((run) => run.id)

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

/** Deletes the repository `deleted` with the real job. */
async function deleteRepository(gitUrl: string): Promise<void> {
  await withOrgDbContext(orgId, (db) =>
    db
      .insert(repositories)
      .values({ id: deleted, orgId, name: "acme/gone", gitUrl }),
  )
  await enqueueRepositoryDeletionWorkflow(
    { orgId, repositoryId: deleted },
    { error: () => undefined },
  )
  await deleteEnded("repository-deletion")
}

it("the delete of a Workspace deletes each run that names it, and keeps the runs of another Workspace", async () => {
  await projection(deleted)
  await end(await projection(deleted))
  await end(await scan([deleted, kept]))
  await ingestion([deleted], `repo_${randomUUID()}`)
  const other = await projection(kept)
  const otherScan = await scan([kept])

  await enqueueKnowledgePurge({ orgId, workspaceId: deleted })
  await deleteEnded("knowledge-purge")
  expect(await runs()).toEqual({ [other]: "pending", [otherScan]: "pending" })
  expect(await runsWithId()).toEqual([])
})

it("an ingestion run for two Workspaces stays until both are deleted", async () => {
  const shared = await ingestion([deleted, kept], `repo_${randomUUID()}`)
  await end(shared)
  expect(await deleteRunsNaming({ orgId, id: deleted })).toBe(false)
  expect(await runs()).toEqual({ [shared]: "completed" })

  await withOrgDbContext(orgId, (db) =>
    db.delete(workspaces).where(eq(workspaces.id, kept)),
  )
  expect(await deleteRunsNaming({ orgId, id: kept })).toBe(true)
  expect(await runs()).toEqual({})
})

it("the delete of a repository that no Workspace uses deletes each run that names it", async () => {
  await index(deleted)
  await end(await index(deleted))
  // The Workspace used the repository before, and does not use it now.
  await end(await ingestion([kept], deleted))
  // The id in a file path is no reference.
  const other = await index(`repo_${randomUUID()}`, [deleted])

  await deleteRepository(`https://github.com/acme/${deleted}`)
  expect(await runs()).toEqual({ [other]: "pending" })
  expect(await runsWithId()).toEqual([other])
})

it("the delete of a repository keeps the runs of a Workspace that uses it", async () => {
  await end(await index(deleted))
  const ofUser = await ingestion([kept], deleted)
  await end(ofUser)

  await deleteRepository(`https://github.com/acme/${kept}.git`)
  expect(await runs()).toEqual({ [ofUser]: "completed" })
})

it("the delete of a repository that has no row deletes its runs, and keeps the runs of each Workspace", async () => {
  await end(await index(deleted))
  const ofWorkspace = await ingestion([kept], deleted)
  await end(ofWorkspace)

  await ow.runWorkflow(repositoryDeletion.spec, {
    orgId,
    repositoryId: deleted,
  })
  await deleteEnded("repository-deletion")
  expect(await runs()).toEqual({ [ofWorkspace]: "completed" })
})

it("a canceled run stays for one hour, and an open run that works for another Workspace too ends by itself with its child", async () => {
  const scope = { orgId, id: deleted }
  const open = await projection(deleted)
  const parent = await scan([])
  const step = await addStep(parent, "scan", {
    workspaces: [deleted, kept].map((workspaceId) => ({ workspaceId })),
  })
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
  await end(child)
  await passHourAfterCancel(orgId)
  expect(await deleteRunsNaming(scope)).toBe(true)
  expect(await runs()).toEqual({ [parent]: "pending", [child]: "completed" })
  await end(parent)
  expect(await deleteRunsNaming(scope)).toBe(true)
  expect(await runs()).toEqual({})
  expect(await deleteRunsNaming(scope)).toBe(false)
})
