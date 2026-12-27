import { sql } from "drizzle-orm"

import {
  assertNotInOrgDbContext,
  getOrgDb,
  withOrgDbContext,
} from "../db/client.js"
import { enqueueWorkflow } from "./client.js"
import { openWorkflowNamespaceId } from "./namespace.js"
import { workspaceTipCheck } from "./workflows/workspace-tip-check.js"

/**
 * Resolves true when a run is queued or running that will write a result.
 * `hour` is the UTC hour (`YYYY-MM-DDTHH`) of the retry keys of the check;
 * `availableAt` is the time that the run starts.
 */
export async function enqueueWorkspaceTipCheck(
  orgId: string,
  log: { error: (err: Error) => void },
  options?: { idempotencyKey?: string; hour?: string; availableAt?: Date },
): Promise<boolean> {
  assertNotInOrgDbContext()
  const { hour, ...runOptions } = options ?? {}
  try {
    const handle = await enqueueWorkflow(
      workspaceTipCheck.spec,
      { orgId, ...(hour ? { hour } : {}) },
      runOptions,
    )
    // A repeated idempotency key returns the earlier run. That run still
    // writes a result only while it is pending or running.
    return ["pending", "running"].includes(handle.workflowRun.status)
  } catch (err: unknown) {
    log.error(err instanceof Error ? err : new Error(String(err)))
    return false
  }
}

/**
 * The tip check that a person asks for, at most one each minute. Its key is
 * not the key of a page load, which can use the same minute first.
 */
export function enqueueRequestedTipCheck(
  orgId: string,
  log: { error: (err: Error) => void },
): Promise<boolean> {
  return enqueueWorkspaceTipCheck(orgId, log, {
    idempotencyKey: `tip-check-requested:${orgId}:${Math.floor(Date.now() / 60_000)}`,
  })
}

/**
 * Whether a tip check that a person asked for is not finished. The run queue
 * is the source, so the Workspace row keeps its last known write access. After
 * 3 minutes the run does not count: the UI then offers a new check.
 */
export async function requestedTipCheckRunning(
  orgId: string,
): Promise<boolean> {
  const result = await withOrgDbContext(orgId, () =>
    getOrgDb().execute(sql`
      select 1
      from openworkflow.workflow_runs
      where namespace_id = ${openWorkflowNamespaceId()}
        and workflow_name = 'workspace-tip-check'
        and status in ('pending', 'running', 'sleeping')
        and input->>'orgId' = ${orgId}
        and idempotency_key like 'tip-check-requested:%'
        and created_at > now() - interval '3 minutes'
      limit 1
    `),
  )
  return result.rows.length > 0
}
