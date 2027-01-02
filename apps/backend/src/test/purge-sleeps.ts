import { sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"

/** One hour passes for the canceled runs of the org. */
export async function passHourAfterCancel(orgId: string): Promise<void> {
  await getSystemDb().execute(sql`
    update openworkflow.workflow_runs
    set finished_at = finished_at - interval '1 hour'
    where status = 'canceled' and workflow_name <> 'knowledge-purge'
      and input->>'orgId' = ${orgId}
  `)
}

/**
 * Ends each sleep of the purge runs of the org and of its repository deletions
 * now, as a clock that runs fast: the sleep step and the parked run.
 */
export async function skipPurgeSleeps(orgId: string): Promise<void> {
  await passHourAfterCancel(orgId)
  const runs = sql`select id from openworkflow.workflow_runs
    where namespace_id = ${openWorkflowNamespaceId()}
      and workflow_name in ('knowledge-purge', 'repository-deletion')
      and input->>'orgId' = ${orgId}`
  await getSystemDb().execute(sql`
    update openworkflow.step_attempts
    set context = jsonb_set(context, '{resumeAt}', '"1970-01-01T00:00:00.000Z"')
    where namespace_id = ${openWorkflowNamespaceId()}
      and kind = 'sleep' and status = 'running' and workflow_run_id in (${runs})
  `)
  await getSystemDb().execute(sql`
    update openworkflow.workflow_runs set available_at = now()
    where id in (${runs}) and status = 'running' and worker_id is null
      and available_at > now()
  `)
}
