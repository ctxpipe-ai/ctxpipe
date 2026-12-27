import { sql } from "drizzle-orm"

import {
  assertNotInOrgDbContext,
  getOrgDb,
  withOrgDbContext,
} from "../db/client.js"
import { enqueueWorkflow } from "./client.js"
import { openWorkflowNamespaceId } from "./namespace.js"
import { workspaceTipCheck } from "./workflows/workspace-tip-check.js"

type TipCheckOptions = {
  idempotencyKey?: string
  /** The UTC hour (`YYYY-MM-DDTHH`) of the retry keys of the check. */
  hour?: string
  /** The time that the run starts. */
  availableAt?: Date
}

/** The status of the queued run, or of the earlier run with the same key. */
async function queueTipCheck(
  orgId: string,
  log: { error: (err: Error) => void },
  options?: TipCheckOptions,
): Promise<string | null> {
  assertNotInOrgDbContext()
  const { hour, ...runOptions } = options ?? {}
  try {
    const handle = await enqueueWorkflow(
      workspaceTipCheck.spec,
      { orgId, ...(hour ? { hour } : {}) },
      runOptions,
    )
    return handle.workflowRun.status
  } catch (err: unknown) {
    log.error(err instanceof Error ? err : new Error(String(err)))
    return null
  }
}

/** Resolves true when a run is queued or running that will write a result. */
export async function enqueueWorkspaceTipCheck(
  orgId: string,
  log: { error: (err: Error) => void },
  options?: TipCheckOptions,
): Promise<boolean> {
  const status = await queueTipCheck(orgId, log, options)
  return status === "pending" || status === "running"
}

/**
 * The tip check that a person asks for, at most one each minute. Its key is
 * not the key of a page load, which can use the same minute first. When the
 * check of this minute already started, the next minute gets one: a person who
 * comes back from GitHub always gets a check of the change.
 */
export async function enqueueRequestedTipCheck(
  orgId: string,
  log: { error: (err: Error) => void },
): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = (at: number) => `tip-check-requested:${orgId}:${at}`
  const status = await queueTipCheck(orgId, log, {
    idempotencyKey: key(minute),
  })
  if (status !== "pending")
    await queueTipCheck(orgId, log, {
      idempotencyKey: key(minute + 1),
      availableAt: new Date((minute + 1) * 60_000),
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
