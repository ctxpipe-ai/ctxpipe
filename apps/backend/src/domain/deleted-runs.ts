import { type SQL, sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { workspaces } from "../db/schema/workspaces.js"
import { OPEN_RUN_STATUSES } from "./workspace-sources/sync-events.js"

/**
 * Deletes the workflow runs that name `id`, a deleted Workspace or repository
 * of the organization, with their step attempts. Returns whether it found one:
 * the caller runs this again until nothing is left.
 *
 * A run names the id in its input, its output or a step. These runs stay:
 * - A run that also names a Workspace that exists. It belongs to that
 *   Workspace too, whose ingestion history and next runs read it. It goes with
 *   the last Workspace that it names.
 * - The runs that delete a Workspace or a repository. They hold only ids.
 *
 * First it cancels the open runs whose input names the id. It leaves these for
 * a later call, and returns true:
 * - A run canceled in the last hour. A step that was in progress goes on, and
 *   reads the status of its run before an effect (`workflowRunEnded`).
 * - A run that is open and names the id only in a step: it is a run of the
 *   organization, and it ends by itself.
 * - A run whose parent is open: the parent reads its result.
 */
export async function deleteRunsNaming({
  orgId,
  id,
}: {
  orgId: string
  id: string
}): Promise<boolean> {
  return withOrgDbContext(orgId, async (tx) => {
    const names = (value: SQL) => sql`(
    strpos(to_jsonb(run)::text, ${value}) > 0 or exists (
      select 1 from openworkflow.step_attempts attempt
      where attempt.namespace_id = run.namespace_id
        and attempt.workflow_run_id = run.id
        and strpos(to_jsonb(attempt)::text, ${value}) > 0
    )
  )`
    const ofDeleted = sql`
    run.input->>'orgId' = ${orgId}
    and run.workflow_name not in ('knowledge-purge', 'repository-deletion')
    and ${names(sql`${id}::text`)}
    and not exists (
      select 1 from ${workspaces}
      where ${workspaces.orgId} = ${orgId} and ${names(sql`${workspaces.id}`)}
    )`
    const open = (status: SQL) =>
      sql`${status} in (${sql.join(
        OPEN_RUN_STATUSES.map((value) => sql`${value}`),
        sql`, `,
      )})`
    const parentIsOpen = sql`exists (
    select 1 from openworkflow.step_attempts step
    join openworkflow.workflow_runs parent
      on parent.namespace_id = step.namespace_id
      and parent.id = step.workflow_run_id
    where step.namespace_id = run.parent_step_attempt_namespace_id
      and step.id = run.parent_step_attempt_id
      and ${open(sql`parent.status`)}
  )`
    // A child goes after its parent. As the cancel of OpenWorkflow, which
    // reaches only its own namespace.
    for (let canceled = 1; canceled > 0;)
      canceled =
        (
          await tx.execute(sql`
            update openworkflow.workflow_runs run
            set status = 'canceled', worker_id = null, available_at = null,
              finished_at = now(), updated_at = now()
            where ${ofDeleted} and ${open(sql`run.status`)}
              and strpos(run.input::text, ${id}) > 0
              and not ${parentIsOpen}
          `)
        ).rowCount ?? 0
    const found = await tx.execute<{
      namespace: string
      id: string
      waits: boolean
    }>(sql`
      select run.namespace_id as namespace, run.id,
        ${open(sql`run.status`)}
          or (run.status = 'canceled' and run.finished_at > now() - interval '1 hour')
          or ${parentIsOpen} as waits
      from openworkflow.workflow_runs run
      where ${ofDeleted}
    `)
    // One statement for each run: the step outputs of one run can be large.
    for (const run of found.rows)
      if (!run.waits)
        await tx.execute(sql`
          delete from openworkflow.workflow_runs
          where namespace_id = ${run.namespace} and id = ${run.id}
        `)
    return found.rows.length > 0
  })
}
