import type { BackendPostgres } from "openworkflow/postgres"

import { INGESTION_SHARD_WORKFLOW_NAME } from "../domain/ingestion/ingestion-run.js"
import { parseOpenWorkflowConcurrency } from "./codesearchCapacity.js"

/**
 * The worker slots of this process that ingestion shards can use: half of
 * its OpenWorkflow concurrency (ADR-027), at least 1. Each worker gets its
 * part of the cluster budget, so all shards of the deployment use at most
 * half of that budget, and the other workflows (for example the webhook
 * syncs) always keep the other half (ADR-052, revision 2026-11-25). This
 * cap protects the worker capacity, not a model provider. It goes when a
 * shard stops holding its worker slot.
 */
export function ingestWorkerShare(
  env: Record<string, string | undefined> = process.env,
): number {
  return Math.max(
    1,
    Math.floor(parseOpenWorkflowConcurrency(env.OPENWORKFLOW_CONCURRENCY) / 2),
  )
}

/**
 * Keep the ingestion shards of this worker process in its worker share, and
 * end each poll of the process at its first empty claim.
 *
 * While the slots of the process run `share` shards, a claim of the process
 * does not take a shard run (the claim counts them in the OpenWorkflow runs
 * table, with a live lease). A shard that has no place stays in the queue: `WorkerQueueDepth`
 * counts it, so the worker scales out. The claim order gives a free place
 * in any worker process to a shard of the org that runs the fewest runs
 * (CTX-1707), and in that org to the shard that waits longest (CTX-1634).
 * The claims of one process run one at a time, so
 * the claims of one poll cannot take more places than are free.
 *
 * When a claim finds no run, the other free slots would ask Postgres the same
 * question. Thus an idle process sends one claim for each poll, not one for
 * each slot (CTX-2129). A run that arrives after that claim starts at the
 * next poll.
 */
export function limitIngestShardClaims(backend: BackendPostgres): void {
  const share = ingestWorkerShare()
  const claim = backend.claimWorkflowRun.bind(backend)
  // OpenWorkflow gives each slot of a worker one fixed id.
  const slots = new Set<string>()
  let previous: Promise<unknown> = Promise.resolve()
  // The claims that did not end yet. OpenWorkflow waits for the claims of a
  // poll before the next poll, so these are claims of the same poll. Only
  // after a failed claim can the next poll start while a claim is open. It
  // can then end early, and the poll after it claims again.
  let open = 0
  backend.claimWorkflowRun = (params) => {
    slots.add(params.workerId)
    const samePoll = open > 0
    open += 1
    const claimed = previous
      .then((last) =>
        samePoll && last === null
          ? null
          : claim({
              ...params,
              workflowSlotLimit: {
                workflowName: INGESTION_SHARD_WORKFLOW_NAME,
                workerIds: [...slots],
                max: share,
              },
            }),
      )
      .finally(() => {
        open -= 1
      })
    previous = claimed.catch(() => undefined)
    return claimed
  }
}
