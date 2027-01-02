import { sql } from "drizzle-orm"
import { z } from "zod"

import { getSystemDb } from "../../db/client.js"
import {
  collectAllCheckouts,
  type PublishedRebuild,
} from "../../domain/codesearchCheckoutGc.js"
import { OPEN_RUN_STATUSES } from "../../domain/workspace-sources/sync-events.js"
import { enqueueWorkflow } from "../client.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { enqueueCodesearchRebuild } from "../enqueue-codesearch-rebuild.js"

/**
 * The hourly collection of old codesearch checkouts (CTX-973): each run
 * deletes the clones, SCIP files, Zoekt shards, and rows of the checkout keys
 * that no reader needs (`collectAllCheckouts`). Each run first queues the run
 * of the next hour, so a failure later in the run does not stop the chain.
 * The worker start queues the run of the current hour, which starts the
 * chain again after a lost schedule and collects once after each deploy.
 * A repository whose published checkout codesearch no longer has (after the
 * codesearch cache reset) gets a codesearch-only index of its published
 * revision: no knowledge ingestion and no model cost.
 * The job serves each organization, so its run stores only counts.
 */
export const codesearchCheckoutGc = defineWorkflow(
  {
    name: "codesearch-checkout-gc",
    schema: z.object({ hour: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}$/) }),
  },
  async ({ input, step }) => {
    const hourStart = Date.parse(`${input.hour}:00:00.000Z`)
    await step.run({ name: "schedule-next-hour" }, () =>
      scheduleCodesearchCheckoutGc(new Date(hourStart + 3_600_000)),
    )
    // One step, so that the list of the rebuilds is in no step output. A run
    // of an earlier version that finished its step `collect` collects again
    // here, and the key of the hour queues no second index.
    return step.run({ name: "collect-and-rebuild" }, async () => {
      const { rebuilds, ...counts } = await collectAllCheckouts()
      await startPublishedRebuilds(rebuilds, input.hour)
      return { ...counts, rebuilds: rebuilds.length }
    })
  },
)

/**
 * Queues one codesearch-only `repository-index` run for each published
 * revision that codesearch lost. The key of the hour lets a later hour try a
 * failed index again.
 */
export async function startPublishedRebuilds(
  rebuilds: PublishedRebuild[],
  hour: string,
): Promise<void> {
  for (const rebuild of rebuilds)
    await enqueueCodesearchRebuild(
      rebuild,
      `repository-index-rebuild:${rebuild.repositoryId}:${rebuild.sha}:${hour}`,
    )
}

/**
 * Deletes the finished runs of this job that store a list of rebuilds, with
 * their step attempts. An earlier version stored the list. Each deploy calls
 * it on the owner URL.
 */
export async function deleteRunsWithRebuildList(): Promise<void> {
  await getSystemDb().execute(sql`
    delete from openworkflow.workflow_runs run
    where run.workflow_name = ${codesearchCheckoutGc.spec.name}
      and run.status not in (${sql.join(
        OPEN_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
      and (
        run.output #> '{rebuilds,0}' is not null
        or exists (
          select 1 from openworkflow.step_attempts attempt
          where attempt.namespace_id = run.namespace_id
            and attempt.workflow_run_id = run.id
            and attempt.output #> '{rebuilds,0}' is not null
        )
      )
  `)
}

/** Queue the run of the UTC hour of `at`, to start at `at`. */
export async function scheduleCodesearchCheckoutGc(at: Date): Promise<void> {
  const hour = at.toISOString().slice(0, 13)
  await enqueueWorkflow(
    codesearchCheckoutGc.spec,
    { hour },
    { availableAt: at, idempotencyKey: `codesearch-checkout-gc:${hour}` },
  )
}
