import { and, eq, type SQL, sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { repositories } from "../db/schema/repositories.js"
import { workspaces } from "../db/schema/workspaces.js"
import { listLinkedRepositoryPins } from "../models/workspace-source-state.js"
import {
  INGESTION_SHARD_WORKFLOW_NAME,
  INGESTION_V2_WORKFLOW_NAME,
} from "./ingestion/ingestion-run.js"
import { OPEN_RUN_STATUSES } from "./workspace-sources/sync-events.js"
import { normalizeWorkspaceRepositoryUrl } from "./workspaces/slug.js"

/**
 * The Workspaces that use the repository: it is their own repository, or a
 * source of them. Null when the repository has no row.
 */
export async function workspacesUsingRepository({
  orgId,
  repositoryId,
}: {
  orgId: string
  repositoryId: string
}): Promise<string[] | null> {
  return withOrgDbContext(orgId, async (db) => {
    const [repository] = await db
      .select({ gitUrl: repositories.gitUrl })
      .from(repositories)
      .where(
        and(eq(repositories.id, repositoryId), eq(repositories.orgId, orgId)),
      )
    if (!repository) return null
    const own = await db
      .select({
        workspaceId: workspaces.id,
        gitUrl: workspaces.workspaceRepositoryUrl,
      })
      .from(workspaces)
      .where(eq(workspaces.orgId, orgId))
    const url = normalizeWorkspaceRepositoryUrl(repository.gitUrl)
    return [
      ...new Set(
        [...own, ...(await listLinkedRepositoryPins(db, { orgId }))]
          .filter((row) => normalizeWorkspaceRepositoryUrl(row.gitUrl) === url)
          .map((row) => row.workspaceId),
      ),
    ]
  })
}

/**
 * Deletes the workflow runs that name `id`, a deleted Workspace or repository
 * of the organization, with their step attempts. Returns whether it found one:
 * the caller runs this again until nothing is left.
 *
 * A run names an id in a field for ids of its input, its output or a step
 * output. An id in other text, for example a file path, does not count.
 *
 * These runs stay, because a Workspace that exists reads them:
 * - For a repository (with `users`), each run of a Workspace that uses it.
 *   Null: nobody knows the users, so each run of a Workspace stays.
 * - For a Workspace, each ingestion run that also has another Workspace as its
 *   destination: it is the base of the next ingestion there. It goes with the
 *   last of its Workspaces.
 *
 * First it cancels each open run that names the id and no Workspace that
 * stays. It leaves these for a later call, and returns true:
 * - A run canceled in the last hour. A step that was in progress goes on, and
 *   reads the status of its run before an effect (`workflowRunEnded`).
 * - An open run that also works for another Workspace. It ends by itself.
 * - A run whose parent is open: the parent reads its result.
 */
export async function deleteRunsNaming({
  orgId,
  id,
  users,
}: {
  orgId: string
  id: string
  /** The Workspaces that use the repository ({@link workspacesUsingRepository}). */
  users?: string[] | null
}): Promise<boolean> {
  const fields = [
    "@.workspaceId",
    "@.workspaceIds[*]",
    "@.workspaces[*]",
    "@.destinations[*]",
    "@.needsUpgrade[*]",
    "@.repositoryId",
    "@.sourceRepositoryId",
  ]
  const path = `$.** ? (${fields.map((field) => `${field} == $id`).join(" || ")})`
  const holds = (json: SQL, value: SQL) =>
    sql`coalesce(jsonb_path_exists(${json}, ${path}::jsonpath, jsonb_build_object('id', ${value})), false)`
  const names = (value: SQL) => sql`(
      ${holds(sql`run.input`, value)} or ${holds(sql`run.output`, value)}
      or exists (
        select 1 from openworkflow.step_attempts attempt
        where attempt.namespace_id = run.namespace_id
          and attempt.workflow_run_id = run.id
          and ${holds(sql`attempt.output`, value)}
      )
    )`
  const list = (values: readonly string[]) =>
    sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    )
  // `knowledge-purge` and `repository-deletion` hold only ids and counts.
  const named = sql`
      run.input->>'orgId' = ${orgId}
      and run.workflow_name not in ('knowledge-purge', 'repository-deletion')
      and ${names(sql`${id}::text`)}`
  const shared = sql`exists (
      select 1 from ${workspaces}
      where ${workspaces.orgId} = ${orgId}
        and ${users ? sql`${workspaces.id} = any(string_to_array(${users.join(",")}, ','))` : sql`true`}
        and ${names(sql`${workspaces.id}`)}
    )`
  const stays =
    users !== undefined
      ? shared
      : sql`(
          run.workflow_name in (${INGESTION_V2_WORKFLOW_NAME}, ${INGESTION_SHARD_WORKFLOW_NAME})
          and ${shared}
        )`
  const parentIsOpen = sql`exists (
      select 1 from openworkflow.step_attempts step
      join openworkflow.workflow_runs parent
        on parent.namespace_id = step.namespace_id
        and parent.id = step.workflow_run_id
      where step.namespace_id = run.parent_step_attempt_namespace_id
        and step.id = run.parent_step_attempt_id
        and parent.status in (${list(OPEN_RUN_STATUSES)})
    )`

  // A child goes after its parent. As the cancel of OpenWorkflow, which
  // reaches only its own namespace.
  await withOrgDbContext(orgId, async (tx) => {
    for (let canceled = 1; canceled > 0;)
      canceled =
        (
          await tx.execute(sql`
            update openworkflow.workflow_runs run
            set status = 'canceled', worker_id = null, available_at = null,
              finished_at = now(), updated_at = now()
            where run.status in (${list(OPEN_RUN_STATUSES)})
              and ${named} and not ${shared} and not ${parentIsOpen}
          `)
        ).rowCount ?? 0
  })
  return withOrgDbContext(orgId, async (tx) => {
    const result = await tx.execute<{ found: boolean }>(sql`
      with found as materialized (
        select run.namespace_id, run.id,
          run.status in (${list(OPEN_RUN_STATUSES)})
            or (run.status = 'canceled' and run.finished_at > now() - interval '1 hour')
            or ${parentIsOpen} as waits
        from openworkflow.workflow_runs run
        where ${named} and not ${stays}
      ), deleted as (
        delete from openworkflow.workflow_runs run using found
        where run.namespace_id = found.namespace_id and run.id = found.id
          and not found.waits
      )
      select exists (select 1 from found) as found
    `)
    return result.rows[0]?.found === true
  })
}
