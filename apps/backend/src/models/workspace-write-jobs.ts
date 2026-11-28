import { isDeepStrictEqual } from "node:util"

import {
  and,
  eq,
  inArray,
  isNotNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm"

import { requireCurrentOrgId } from "../auth/context.js"
import { getOrgDb, withOrgDbContext } from "../db/client.js"
import { workspaceWriteJobs } from "../db/schema/workspaces.js"
import { safeFailureSummary } from "../domain/upgrades/failure.js"
import type { RepositoryRename } from "../domain/workspace-sources/repository-renames.js"
import type { UnbornBootstrapBinding } from "../domain/workspaces/bootstrap-input.js"
import type { ConnectorMirrorSource } from "../domain/workspaces/connector-mirror.js"
import type { IngestPublishSource } from "../domain/workspaces/extraction-source.js"
import {
  sameWorkspaceRevision,
  type WorkspaceRevision,
} from "../domain/workspaces/revision.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import {
  type WorkspaceSemanticHandoff,
  type WorkspaceWriteJobPayload,
  type WriteJobUnchangedFiles,
  WRITE_JOB_STATUSES,
} from "../domain/workspaces/write-job-intent.js"
import type { WorkspaceWriteJobKind } from "../domain/workspaces/write-jobs.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import type { GitFileChange } from "../services/git/file-change.js"
import { orgSql } from "./workspace-sql.js"

export async function getWriteJobCommitSha(
  jobId: string,
): Promise<string | null> {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .select({ commitSha: workspaceWriteJobs.commitSha })
      .from(workspaceWriteJobs)
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          eq(workspaceWriteJobs.status, WRITE_JOB_STATUSES.completed),
        ),
      )
      .limit(1)
    return row?.commitSha ?? null
  })
}

/**
 * The status of one Files pane write job in a Workspace. Row-level security
 * keeps the read in the org of the caller; the Workspace and kind filters keep
 * it to Files pane jobs of that Workspace.
 *
 * A run that ended with an error before it recorded its result leaves the row
 * `queued` or `running`. The read sets such a row to `failed` and gives the
 * error of the run as the reason, so a caller that polls the job stops with
 * a cause and does not wait for a result that never comes.
 */
export async function getWorkspaceFileJobStatus(
  workspaceId: string,
  jobId: string,
): Promise<{ status: string; failureReason: string | null } | null> {
  return orgSql(async () => {
    const forJob = [
      eq(workspaceWriteJobs.id, jobId),
      eq(workspaceWriteJobs.workspaceId, workspaceId),
      eq(workspaceWriteJobs.kind, "ui_file_edit"),
    ]
    const failed = await failJobsWithEndedRun(
      ...forJob,
      inArray(workspaceWriteJobs.status, [
        WRITE_JOB_STATUSES.queued,
        WRITE_JOB_STATUSES.running,
        WRITE_JOB_STATUSES.paused,
      ]),
    ).returning({
      runId: sql<string>`${workspaceWriteJobs.payload}->>'workflowRunId'`,
    })
    if (failed.length > 0) {
      const { rows } = await getOrgDb().execute<{ message: string | null }>(
        sql`select error->>'message' as message from openworkflow.workflow_runs where id = ${failed[0]?.runId ?? null}`,
      )
      const summary = safeFailureSummary(rows[0]?.message ?? "")
      await getOrgDb()
        .update(workspaceWriteJobs)
        .set({
          payload: sql`jsonb_set(${workspaceWriteJobs.payload}, '{failureReason}', to_jsonb(${`The write stopped before it finished. ${summary || "ctxpipe recorded no reason."}`}::text))`,
        })
        .where(and(...forJob, eq(workspaceWriteJobs.status, "failed")))
    }
    const [row] = await getOrgDb()
      .select({
        status: workspaceWriteJobs.status,
        payload: workspaceWriteJobs.payload,
      })
      .from(workspaceWriteJobs)
      .where(and(...forJob))
      .limit(1)
    if (!row) return null
    return {
      status: row.status,
      failureReason: row.payload?.failureReason ?? null,
    }
  })
}

/** Set the status of a job. `failureReason` records why a job failed. */
export async function persistWriteJobStatus(
  jobId: string,
  status: string,
  failureReason?: string,
): Promise<void> {
  await orgSql(async () => {
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        status,
        updatedAt: new Date(),
        ...(failureReason
          ? {
              payload: sql`jsonb_set(coalesce(${workspaceWriteJobs.payload}, '{}'::jsonb), '{failureReason}', to_jsonb(${failureReason}::text))`,
            }
          : {}),
      })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          ne(workspaceWriteJobs.status, WRITE_JOB_STATUSES.completed),
        ),
      )
  })
}

export async function listPausedWriteJobs(workspaceId: string): Promise<
  Array<{
    id: string
    kind: WorkspaceWriteJobKind
    generation: number
    desiredSha: string | null
    status: string
    payload: WorkspaceWriteJobPayload | null
  }>
> {
  return orgSql(async () => {
    const rows = await getOrgDb()
      .select({
        id: workspaceWriteJobs.id,
        kind: workspaceWriteJobs.kind,
        generation: workspaceWriteJobs.generation,
        desiredSha: workspaceWriteJobs.desiredSha,
        status: workspaceWriteJobs.status,
        payload: workspaceWriteJobs.payload,
      })
      .from(workspaceWriteJobs)
      .where(
        and(
          eq(workspaceWriteJobs.workspaceId, workspaceId),
          eq(workspaceWriteJobs.status, WRITE_JOB_STATUSES.paused),
          // A paused direct export from before upgrade step 1 never
          // resumes: the export goes only through the upgrade pull request
          // (ADR-053).
          ne(workspaceWriteJobs.kind, "migration_export"),
        ),
      )
    return rows.map((row) => ({
      ...row,
      kind: row.kind as WorkspaceWriteJobKind,
    }))
  })
}

export async function claimPausedWriteJob(jobId: string): Promise<boolean> {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .update(workspaceWriteJobs)
      .set({ status: WRITE_JOB_STATUSES.queued, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          eq(workspaceWriteJobs.status, WRITE_JOB_STATUSES.paused),
          sql`${workspaceWriteJobs.payload}->>'workflowRunId' is null`,
        ),
      )
      .returning({ id: workspaceWriteJobs.id })
    return row != null
  })
}

export async function persistWriteJobCommitSha(
  jobId: string,
  commitSha: string | null,
): Promise<void> {
  await orgSql(async () => {
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        commitSha,
        status: WRITE_JOB_STATUSES.completed,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          ne(workspaceWriteJobs.status, WRITE_JOB_STATUSES.completed),
        ),
      )
  })
}

/**
 * Bind the unpushed candidate commit to the existing command before admitting
 * its child. The handoff names the commit, not its files (CTX-1239).
 */
export async function persistSemanticHandoff(input: {
  jobId: string
  revision: WorkspaceRevision
  nextRevision: WorkspaceRevision
  candidateSha: string
  dropPaths?: string[]
  mirror?: ConnectorMirrorSource
  extraction?: Record<string, unknown>
}) {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, input.jobId))
      .for("update")
    if (
      !row ||
      row.status !== "running" ||
      !row.payload?.workflowRunId ||
      !sameWorkspaceRevision(row.payload.revision, input.revision) ||
      !isDeepStrictEqual(row.payload.mirror, input.mirror) ||
      !isDeepStrictEqual(row.payload.extraction, input.extraction) ||
      row.commitSha !== input.candidateSha
    )
      throw new Error(
        "Semantic handoff requires the owning unpublished command",
      )
    const handoff: WorkspaceSemanticHandoff = {
      ownerRunId: row.payload.workflowRunId,
      candidateSha: input.candidateSha,
      revision: input.nextRevision,
      ...(input.dropPaths ? { dropPaths: input.dropPaths } : {}),
    }
    const existing = row.payload.semanticHandoff
    if (existing) {
      if (
        existing.ownerRunId !== handoff.ownerRunId ||
        existing.candidateSha !== handoff.candidateSha ||
        !isDeepStrictEqual(existing.dropPaths, handoff.dropPaths)
      )
        throw new Error("Write job already has a different semantic handoff")
      // A committed handoff survives loss of this SQL reply. The semantic child
      // owns reconciliation if the remote advances again before step replay.
      return existing
    }
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        payload: { ...row.payload, semanticHandoff: handoff },
        updatedAt: new Date(),
      })
      .where(eq(workspaceWriteJobs.id, input.jobId))
    return handoff
  })
}

/** Native semantic children share their parent's immutable command and result row. */
export async function validateSemanticHandoff(
  input: {
    jobId: string
    workspaceId: string
    revision: WorkspaceRevision
    previousSha: string
    mirror?: ConnectorMirrorSource
    extraction?: Record<string, unknown>
    handoff: { ownerRunId: string; candidateSha: string; dropPaths?: string[] }
    /** The files of a handoff from before CTX-1239. */
    files?: GitFileChange[]
    deletePaths?: string[]
  },
  preparedSha?: string,
) {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, input.jobId))
      .for("update")
    if (
      !row ||
      row.workspaceId !== input.workspaceId ||
      row.payload?.workflowRunId !== input.handoff.ownerRunId ||
      row.payload?.revision?.sha !== input.previousSha ||
      !isDeepStrictEqual(row.payload?.mirror, input.mirror) ||
      !isDeepStrictEqual(row.payload?.extraction, input.extraction) ||
      !isDeepStrictEqual(row.payload?.semanticHandoff, {
        ...input.handoff,
        revision: input.revision,
        ...(input.files
          ? { files: input.files, deletePaths: input.deletePaths }
          : {}),
      })
    )
      throw new Error("Semantic child does not match the admitted handoff")
    if (row.status === "completed")
      return row.commitSha
        ? { committed: true as const, commitSha: row.commitSha }
        : { committed: false as const, reason: "no_changes" as const }
    if (row.status !== "running" && row.status !== "paused")
      throw new Error("Semantic parent is not active")
    if (preparedSha) {
      if (
        row.commitSha !== null &&
        row.commitSha !== input.handoff.candidateSha &&
        row.commitSha !== preparedSha
      )
        throw new Error("Semantic handoff already has a different candidate")
      await getOrgDb()
        .update(workspaceWriteJobs)
        .set({ commitSha: preparedSha, updatedAt: new Date() })
        .where(eq(workspaceWriteJobs.id, input.jobId))
    }
    return null
  })
}

/**
 * Record on the job the files that its write leaves unchanged, with the
 * reasons: the withheld files of an ingestion publish (CTX-1081) or the
 * skipped files of an unlink retraction. The lists can be long, so no step
 * output holds them (CTX-1239): the workflow reads them back for its result.
 */
export async function persistWriteJobUnchangedFiles(
  jobId: string,
  unchanged: WriteJobUnchangedFiles,
): Promise<void> {
  await orgSql(async () => {
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        payload: sql`jsonb_set(coalesce(${workspaceWriteJobs.payload}, '{}'::jsonb), '{unchangedFiles}', ${JSON.stringify(unchanged)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(eq(workspaceWriteJobs.id, jobId))
  })
}

/** The files that the write of a job left unchanged (`persistWriteJobUnchangedFiles`). */
export async function getWriteJobUnchangedFiles(
  jobId: string,
): Promise<WriteJobUnchangedFiles> {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .select({ payload: workspaceWriteJobs.payload })
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, jobId))
      .limit(1)
    return row?.payload?.unchangedFiles ?? {}
  })
}

/** Record the immutable candidate before remote I/O, without claiming publication. */
export async function persistWriteJobPreparedCommit(
  jobId: string,
  commitSha: string,
): Promise<void> {
  await orgSql(async () => {
    const [row] = await getOrgDb()
      .update(workspaceWriteJobs)
      .set({ commitSha, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          ne(workspaceWriteJobs.status, WRITE_JOB_STATUSES.completed),
          sql`(${workspaceWriteJobs.commitSha} is null or ${workspaceWriteJobs.commitSha} = ${commitSha})`,
        ),
      )
      .returning({ id: workspaceWriteJobs.id })
    if (!row)
      throw new Error(
        "Write job already has a different commit or no longer exists",
      )
  })
}

/** Only a durably rejected push may release its exact unpublished candidate. */
export async function discardWriteJobPreparedCommit(
  jobId: string,
  candidateSha: string,
): Promise<void> {
  await orgSql(async () => {
    const [row] = await getOrgDb()
      .update(workspaceWriteJobs)
      .set({ commitSha: null, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          eq(workspaceWriteJobs.status, WRITE_JOB_STATUSES.running),
          sql`(${workspaceWriteJobs.commitSha} = ${candidateSha} or ${workspaceWriteJobs.commitSha} is null)`,
        ),
      )
      .returning({ id: workspaceWriteJobs.id })
    if (!row)
      throw new Error("Unpublished candidate changed before semantic retry")
  })
}

/**
 * Resolve only this command's accepted native owner, including a lost admission reply.
 *
 * Each lookup reads one run through an index, by its id or by its idempotency key (CTX-1708). Row-level security on
 * `workflow_runs` lets Postgres use a condition in an index only when its functions are leakproof. `->>`, `||` and
 * `replace` are not, also on a column of the job. So each value from the job that an index condition compares is in a
 * scalar subquery of its own: Postgres computes it first and compares a parameter. With the value inline, each lookup
 * read every run of the table. The two lookups cannot both find a run: the second runs only with no `workflowRunId`.
 */
function nativeWriteJobOwnerId() {
  const namespaceId = openWorkflowNamespaceId()
  const ofThisCommand = sql`scheduled.namespace_id = ${namespaceId}
      and scheduled.workflow_name = (select 'workspace-write-' || replace(workspace_write_jobs.kind, '_', '-'))
      and scheduled.version is null
      and scheduled.input->>'orgId' = workspace_write_jobs.org_id
      and scheduled.input->>'workspaceId' = workspace_write_jobs.workspace_id
      and scheduled.input->>'jobId' = workspace_write_jobs.id`
  return sql<string | null>`coalesce(
    (select scheduled.id from openworkflow.workflow_runs scheduled
      where scheduled.id = (select workspace_write_jobs.payload->>'workflowRunId')
        and ${ofThisCommand}),
    (select scheduled.id from openworkflow.workflow_runs scheduled
      where workspace_write_jobs.payload->>'workflowRunId' is null
        and scheduled.idempotency_key = workspace_write_jobs.id
        and ${ofThisCommand}
        and (scheduled.input->'revision' = workspace_write_jobs.payload->'revision'
          or (workspace_write_jobs.kind = 'bootstrap' and scheduled.input->'bootstrapBinding' = workspace_write_jobs.payload->'bootstrapBinding'))
      order by scheduled.created_at, scheduled.id limit 1))`
}

/**
 * Set `failed` on a job whose owning run is terminal. Exported for the plan
 * test, which shows that each read of a run uses an index.
 */
export function failJobsWithEndedRun(...conditions: SQL[]) {
  // OpenWorkflow is the retry authority. Reconcile only a terminal owning run;
  // a failed step whose native retries are still pending must remain running.
  return getOrgDb()
    .update(workspaceWriteJobs)
    .set({
      status: WRITE_JOB_STATUSES.failed,
      payload: sql`jsonb_set(${workspaceWriteJobs.payload}, '{workflowRunId}', to_jsonb(${nativeWriteJobOwnerId()}::text))`,
      updatedAt: new Date(),
    })
    .where(
      and(
        ...conditions,
        // The owner already matches the org, Workspace and job of this row. A
        // scalar read by the primary key, not `exists`: Postgres made the
        // `exists` a join that read every failed and canceled run.
        sql`(select owner.status from openworkflow.workflow_runs owner
          where owner.namespace_id = ${openWorkflowNamespaceId()}
            and owner.id = (select ${nativeWriteJobOwnerId()})) in ('failed', 'canceled')`,
      ),
    )
}

export async function reconcileWorkspaceWriteJob(jobId: string) {
  return orgSql(async () => {
    await failJobsWithEndedRun(
      eq(workspaceWriteJobs.id, jobId),
      inArray(workspaceWriteJobs.status, [
        WRITE_JOB_STATUSES.queued,
        WRITE_JOB_STATUSES.running,
        WRITE_JOB_STATUSES.paused,
      ]),
    )
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, jobId))
      .limit(1)
    return row ?? null
  })
}

/**
 * Reconcile the jobs of a Workspace that stayed `queued` or `running` since
 * before `staleBefore`. A job whose run failed or was canceled becomes
 * `failed`. A `queued` job that has no run lost its run, for example because
 * the process stopped after it stored the job and before it queued the run.
 * Such a job becomes `paused`, so that the resume step queues it again with
 * the same id. When it binds an earlier generation, another repository URL
 * or another default branch, a newer binding supersedes it, so it becomes
 * `failed`. Admission refuses such a job, so a retry cannot succeed.
 */
export async function reconcileStaleWriteJobs(
  workspace: {
    id: string
    desiredGeneration: number
    workspaceRepositoryUrl: string
    desiredDefaultBranch?: string | null
  },
  staleBefore: Date,
) {
  return orgSql(async () => {
    const stale = [
      eq(workspaceWriteJobs.workspaceId, workspace.id),
      lt(workspaceWriteJobs.updatedAt, staleBefore),
    ]
    await failJobsWithEndedRun(
      ...stale,
      inArray(workspaceWriteJobs.status, [
        WRITE_JOB_STATUSES.queued,
        WRITE_JOB_STATUSES.running,
      ]),
    )
    const sameBinding = sql<boolean>`(${workspaceWriteJobs.generation} = ${workspace.desiredGeneration}
      and coalesce(${workspaceWriteJobs.payload}->>'jobWorkspaceUrl', ${workspace.workspaceRepositoryUrl}) = ${workspace.workspaceRepositoryUrl}
      and coalesce(${workspaceWriteJobs.payload}->>'defaultBranch', ${workspaceWriteJobs.payload}->'revision'->>'defaultBranch', ${workspace.desiredDefaultBranch ?? null}) is not distinct from ${workspace.desiredDefaultBranch ?? null})`
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        status: sql`case when ${sameBinding} then ${WRITE_JOB_STATUSES.paused} else ${WRITE_JOB_STATUSES.failed} end`,
        payload: sql`case when ${sameBinding} then ${workspaceWriteJobs.payload}
          else jsonb_set(coalesce(${workspaceWriteJobs.payload}, '{}'::jsonb), '{failureReason}', to_jsonb('superseded'::text)) end`,
        updatedAt: new Date(),
      })
      .where(
        and(
          ...stale,
          eq(workspaceWriteJobs.status, WRITE_JOB_STATUSES.queued),
          sql`${workspaceWriteJobs.payload}->>'workflowRunId' is null`,
          sql`${nativeWriteJobOwnerId()} is null`,
        ),
      )
  })
}

/** Immutable command admission and atomic ownership by one native workflow run. */
export async function persistBoundWriteJob(input: {
  id: string
  kind: WorkspaceWriteJobKind
  revision: WorkspaceRevision
  files?: GitFileChange[]
  deletePaths?: string[]
  workflowRunId?: string
  admissionStatus?: "queued" | "paused"
  /** The source repository that an `unlink_retraction` job retracts. */
  retractRepositoryUrl?: string
  /** The removed source file of that repository (ADR-050, 2026-10-16). */
  retractSourcePath?: string
  /** The rename of a `github_repository_rename` job (CTX-1752). */
  rename?: {
    fromUrls: readonly string[]
    toRepository: string
    repositoryId: number
    connectionId: string
  }
  displayName?: string
  previousSha?: string
  extraction?: Record<string, unknown>
  ingest?: IngestPublishSource
  mirror?: ConnectorMirrorSource
}) {
  return orgSql(async () => {
    const payload: WorkspaceWriteJobPayload = {
      revision: input.revision,
      ...(input.extraction ? { extraction: input.extraction } : {}),
      ...(input.ingest ? { ingest: input.ingest } : {}),
      ...(input.mirror ? { mirror: input.mirror } : {}),
      ...(input.previousSha ? { previousSha: input.previousSha } : {}),
      ...(input.displayName !== undefined
        ? { displayName: input.displayName }
        : {}),
      ...(input.files ? { mergeFiles: input.files } : {}),
      ...(input.deletePaths ? { mergeDeletePaths: input.deletePaths } : {}),
      ...(input.retractRepositoryUrl
        ? { retractRepositoryUrl: input.retractRepositoryUrl }
        : {}),
      ...(input.retractSourcePath
        ? { retractSourcePath: input.retractSourcePath }
        : {}),
      ...(input.rename
        ? {
            renameFromUrls: [...input.rename.fromUrls],
            renameToRepository: input.rename.toRepository,
            renameRepositoryId: input.rename.repositoryId,
            renameConnectionId: input.rename.connectionId,
          }
        : {}),
      jobWorkspaceUrl: input.revision.remote.url,
      defaultBranch: input.revision.defaultBranch,
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
    }
    const values = {
      id: input.id,
      orgId: requireCurrentOrgId(),
      workspaceId: input.revision.workspaceId,
      kind: input.kind,
      generation: input.revision.generation,
      desiredSha: input.revision.sha,
      status: input.workflowRunId
        ? "running"
        : (input.admissionStatus ?? "queued"),
      payload,
    }
    await getOrgDb()
      .insert(workspaceWriteJobs)
      .values(values)
      .onConflictDoNothing()
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, input.id))
      .limit(1)
    if (
      !row ||
      row.workspaceId !== input.revision.workspaceId ||
      row.kind !== input.kind ||
      row.generation !== input.revision.generation ||
      row.payload?.jobWorkspaceUrl !== input.revision.remote.url
    )
      throw new Error("Write job id belongs to a different command")
    if (
      row.payload?.revision &&
      !sameWorkspaceRevision(row.payload.revision, input.revision)
    )
      throw new Error("Write job id belongs to a different revision")
    if (
      !isDeepStrictEqual(row.payload?.mergeFiles, input.files) ||
      !isDeepStrictEqual(row.payload?.mergeDeletePaths, input.deletePaths) ||
      !isDeepStrictEqual(row.payload?.mirror, input.mirror) ||
      !isDeepStrictEqual(row.payload?.extraction, input.extraction) ||
      !isDeepStrictEqual(row.payload?.ingest, input.ingest) ||
      row.payload?.previousSha !== input.previousSha ||
      row.payload?.displayName !== input.displayName ||
      row.payload?.retractRepositoryUrl !== input.retractRepositoryUrl ||
      row.payload?.retractSourcePath !== input.retractSourcePath ||
      !isDeepStrictEqual(
        row.payload?.renameFromUrls,
        input.rename && [...input.rename.fromUrls],
      ) ||
      row.payload?.renameToRepository !== input.rename?.toRepository ||
      row.payload?.renameRepositoryId !== input.rename?.repositoryId ||
      row.payload?.renameConnectionId !== input.rename?.connectionId
    )
      throw new Error("Write job id belongs to a different file command")
    if (!input.workflowRunId && row.payload?.revision) {
      if (
        !row.payload.workflowRunId &&
        (row.status === WRITE_JOB_STATUSES.failed ||
          row.status === WRITE_JOB_STATUSES.paused)
      ) {
        await getOrgDb()
          .update(workspaceWriteJobs)
          .set({
            status: input.admissionStatus ?? WRITE_JOB_STATUSES.queued,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(workspaceWriteJobs.id, input.id),
              sql`${workspaceWriteJobs.status} in ('failed', 'paused')`,
              sql`${workspaceWriteJobs.payload}->>'workflowRunId' is null`,
            ),
          )
      }
      return
    }
    if (row.payload?.planning) payload.planning = row.payload.planning
    if (row.payload?.bootstrapBinding)
      payload.bootstrapBinding = row.payload.bootstrapBinding
    const [claimed] = await getOrgDb()
      .update(workspaceWriteJobs)
      .set({ payload, status: values.status, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceWriteJobs.id, input.id),
          sql`${workspaceWriteJobs.commitSha} is null`,
          sql`(${workspaceWriteJobs.payload}->>'workflowRunId' is null or ${workspaceWriteJobs.payload}->>'workflowRunId' = ${input.workflowRunId ?? null})`,
          sql`(${workspaceWriteJobs.payload}->'revision' = ${JSON.stringify(input.revision)}::jsonb or (${workspaceWriteJobs.status} in ('paused', 'queued') and ${workspaceWriteJobs.payload}->'revision' is null))`,
        ),
      )
      .returning({ id: workspaceWriteJobs.id })
    if (!claimed) throw new Error("Write job already has a workflow owner")
  })
}

/** Recover accepted native admission before reporting an enqueue failure. */
export async function reconcileWriteJobAdmission(
  jobId: string,
): Promise<boolean> {
  return orgSql(async () => {
    const db = getOrgDb()
    const [row] = await db
      .select({ ownerId: nativeWriteJobOwnerId() })
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, jobId))
      .for("update")
      .limit(1)
    if (row?.ownerId) {
      await db
        .update(workspaceWriteJobs)
        .set({
          payload: sql`jsonb_set(${workspaceWriteJobs.payload}, '{workflowRunId}', to_jsonb(${row.ownerId}::text))`,
        })
        .where(eq(workspaceWriteJobs.id, jobId))
      return true
    }
    await db
      .update(workspaceWriteJobs)
      .set({ status: WRITE_JOB_STATUSES.failed, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          inArray(workspaceWriteJobs.status, [
            WRITE_JOB_STATUSES.queued,
            WRITE_JOB_STATUSES.paused,
          ]),
          sql`${workspaceWriteJobs.payload}->>'workflowRunId' is null`,
          sql`${nativeWriteJobOwnerId()} is null`,
        ),
      )
    return false
  })
}

/** Claim the same typed bootstrap before a read revision exists. */
export async function persistUnbornBootstrapJob(input: {
  id: string
  binding: UnbornBootstrapBinding
  workflowRunId?: string
  admissionStatus?: "queued" | "paused"
}) {
  return orgSql(async () => {
    const payload: WorkspaceWriteJobPayload = {
      bootstrapBinding: input.binding,
      jobWorkspaceUrl: input.binding.remote.url,
      defaultBranch: input.binding.defaultBranch,
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
    }
    await getOrgDb()
      .insert(workspaceWriteJobs)
      .values({
        id: input.id,
        orgId: requireCurrentOrgId(),
        workspaceId: input.binding.workspaceId,
        kind: "bootstrap",
        generation: input.binding.generation,
        desiredSha: null,
        status: input.workflowRunId
          ? "running"
          : (input.admissionStatus ?? "queued"),
        payload,
      })
      .onConflictDoNothing()
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, input.id))
      .for("update")
    if (
      !row ||
      row.kind !== "bootstrap" ||
      row.workspaceId !== input.binding.workspaceId ||
      row.generation !== input.binding.generation ||
      !isDeepStrictEqual(row.payload?.bootstrapBinding, input.binding)
    )
      throw new Error("Bootstrap id belongs to a different command")
    if (row.status === "completed") return row
    if (
      input.workflowRunId &&
      row.payload?.workflowRunId &&
      row.payload.workflowRunId !== input.workflowRunId
    )
      throw new Error("Bootstrap already has a workflow owner")
    if (!input.workflowRunId && row.payload?.workflowRunId) return row
    const [updated] = await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        payload: { ...row.payload, ...payload },
        status: input.workflowRunId
          ? "running"
          : (input.admissionStatus ?? "queued"),
        updatedAt: new Date(),
      })
      .where(eq(workspaceWriteJobs.id, input.id))
      .returning()
    if (!updated) throw new Error("Bootstrap command disappeared")
    return updated
  })
}

/** A competing first writer supplies a real base for the same bootstrap owner. */
export async function adoptInitializedBootstrapRevision(input: {
  jobId: string
  workflowRunId: string
  binding: UnbornBootstrapBinding
  revision: WorkspaceRevision
  candidateSha: string
}): Promise<void> {
  await orgSql(async () => {
    const [row] = await getOrgDb()
      .select()
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, input.jobId))
      .for("update")
    if (
      !row ||
      row.kind !== "bootstrap" ||
      row.status !== "running" ||
      row.payload?.workflowRunId !== input.workflowRunId ||
      !isDeepStrictEqual(row.payload.bootstrapBinding, input.binding)
    )
      throw new Error("Initialized bootstrap has a different owner")
    if (row.payload.revision) {
      if (!sameWorkspaceRevision(row.payload.revision, input.revision))
        throw new Error("Bootstrap already adopted another revision")
      return
    }
    if (
      row.commitSha !== input.candidateSha ||
      input.revision.workspaceId !== input.binding.workspaceId ||
      input.revision.generation !== input.binding.generation ||
      input.revision.remote.url !== input.binding.remote.url ||
      input.revision.remote.connectionId !==
        input.binding.remote.connectionId ||
      input.revision.defaultBranch !== input.binding.defaultBranch ||
      input.revision.access !== "write-default"
    )
      throw new Error("Initialized bootstrap binding changed")
    await getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        payload: { ...row.payload, revision: input.revision },
        desiredSha: input.revision.sha,
        commitSha: null,
        updatedAt: new Date(),
      })
      .where(eq(workspaceWriteJobs.id, input.jobId))
  })
}

/**
 * The Workspace, the status and the recorded commit of a write job, for the
 * admission of its job refs (CTX-1235). Row-level security keeps the read in
 * the org of the caller.
 */
export async function getWriteJobRefState(jobId: string): Promise<{
  workspaceId: string
  status: string
  commitSha: string | null
} | null> {
  return orgSql(async () => {
    const [row] = await getOrgDb()
      .select({
        workspaceId: workspaceWriteJobs.workspaceId,
        status: workspaceWriteJobs.status,
        commitSha: workspaceWriteJobs.commitSha,
      })
      .from(workspaceWriteJobs)
      .where(eq(workspaceWriteJobs.id, jobId))
      .limit(1)
    return row ?? null
  })
}

/** The status of each write job of the org, by job id. */
export async function listWriteJobStatuses(
  jobIds: readonly string[],
): Promise<Map<string, string>> {
  if (!jobIds.length) return new Map()
  return orgSql(async () => {
    const rows = await getOrgDb()
      .select({ id: workspaceWriteJobs.id, status: workspaceWriteJobs.status })
      .from(workspaceWriteJobs)
      .where(inArray(workspaceWriteJobs.id, [...jobIds]))
    return new Map(rows.map((row) => [row.id, row.status]))
  })
}

/**
 * The GitHub repository renames that ctxpipe applied (CTX-1752), oldest
 * first: each `github_repository_rename` job with a commit. GitHub confirmed
 * each one before admission, and the job row keeps it from then on. Thus the
 * projection of the rename commit, also a projection that runs before the
 * job completes, reads the rename as a rename: the link keeps its pin, and
 * no unlink retraction and no backfill start. A job that changed nothing,
 * or that lost its push, has no commit and does not count. A failed job does
 * not count: its commit can be one that no push sent.
 */
export async function listGithubRepositoryRenames(input: {
  orgId: string
  /** Only the renames of this Workspace; all of the org when absent. */
  workspaceId?: string
  /**
   * Also the jobs that did not finish yet, for the fan-out and the old names of a
   * later rename: a second rename can come before the first one lands.
   */
  pending?: true
}): Promise<Array<RepositoryRename & { workspaceId: string }>> {
  const rows = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({
        workspaceId: workspaceWriteJobs.workspaceId,
        payload: workspaceWriteJobs.payload,
      })
      .from(workspaceWriteJobs)
      .where(
        and(
          eq(workspaceWriteJobs.orgId, input.orgId),
          input.workspaceId
            ? eq(workspaceWriteJobs.workspaceId, input.workspaceId)
            : undefined,
          eq(workspaceWriteJobs.kind, "github_repository_rename"),
          ne(workspaceWriteJobs.status, WRITE_JOB_STATUSES.failed),
          input.pending
            ? or(
                isNotNull(workspaceWriteJobs.commitSha),
                ne(workspaceWriteJobs.status, WRITE_JOB_STATUSES.completed),
              )
            : isNotNull(workspaceWriteJobs.commitSha),
        ),
      )
      .orderBy(workspaceWriteJobs.createdAt, workspaceWriteJobs.id),
  )
  // A job that planned has the names that it applied; a pending job has the
  // names of its admission.
  return rows.flatMap(({ workspaceId, payload }) => {
    const to = payload?.renameAppliedToRepository ?? payload?.renameToRepository
    if (!to) return []
    const toUrl = normalizeWorkspaceRepositoryUrl(`https://github.com/${to}`)
    return (
      payload?.renameAppliedFromUrls ??
      payload?.renameFromUrls ??
      []
    ).map((fromUrl) => ({
      workspaceId,
      fromUrl: normalizeWorkspaceRepositoryUrl(fromUrl),
      toUrl,
    }))
  })
}

/**
 * Record on a `github_repository_rename` job the old URLs and the new name
 * that its plan applies (CTX-1752). GitHub gave them when the plan ran, so
 * they can differ from the names at admission. The step that plans records
 * them before its commit, so that a projection of the commit finds them.
 */
export async function recordGithubRepositoryRenameApplied(
  jobId: string,
  applied: { fromUrls: readonly string[]; toRepository: string },
): Promise<void> {
  await orgSql(() =>
    getOrgDb()
      .update(workspaceWriteJobs)
      .set({
        payload: sql`coalesce(${workspaceWriteJobs.payload}, '{}'::jsonb) || ${JSON.stringify(
          {
            renameAppliedFromUrls: [...applied.fromUrls],
            renameAppliedToRepository: applied.toRepository,
          },
        )}::jsonb`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceWriteJobs.id, jobId),
          eq(workspaceWriteJobs.kind, "github_repository_rename"),
        ),
      ),
  )
}
