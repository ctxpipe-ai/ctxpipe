import { z } from "zod"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import {
  deleteRunsNaming,
  workspacesUsingRepository,
} from "../../domain/deleted-runs.js"
import {
  deleteRepositoryWithCodesearchData,
  prepareRepositoryDeletionPostgres,
} from "../../domain/repositoryDeletion.js"
import { flushWorkflowLog, getLogger } from "../../observability/logger.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { hourlyPasses } from "../hourly-passes.js"
import { withLoggedStepAttempt } from "../withLoggedStepAttempt.js"

const repositoryDeletionInputSchema = z.object({
  repositoryId: z.string().min(1),
  orgId: z.string().min(1),
})

function logWorkflowMilestone(
  step: string,
  fields: Record<string, unknown>,
): void {
  const l = getLogger()
  l.set({
    step,
    component: "openworkflow-worker",
    at: new Date().toISOString(),
    pid: process.pid,
    ...fields,
  })
  l.info(step)
  flushWorkflowLog()
}

const repositoryDeletionWorkflow = (version: string | undefined) =>
  defineWorkflow(
    {
      logFields: (input) => ({
        repositoryId: input.repositoryId,
        orgId: input.orgId,
      }),
      name: "repository-deletion",
      version,
      schema: repositoryDeletionInputSchema,
    },
    async ({ input, step }) => {
      const wls = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
        withLoggedStepAttempt(
          name,
          {
            workflow: "repository-deletion",
            repositoryId: input.repositoryId,
            orgId: input.orgId,
          },
          fn,
        )

      logWorkflowMilestone("repository-deletion.workflow-handler-entered", {
        repositoryId: input.repositoryId,
        orgId: input.orgId,
      })

      const org = await getSystemDb().query.organizations.findFirst({
        where: { id: { eq: input.orgId } },
      })

      if (!org) {
        throw new Error(`Organization not found: ${input.orgId}`)
      }

      // Before the delete: it needs the row.
      const users = await step.run({ name: "find-users" }, () =>
        workspacesUsingRepository(input),
      )
      let result: { deleted: boolean; alreadyGone: boolean }
      try {
        result = await withOrgIdContext(
          { id: org.id, slug: org.slug },
          async () => {
            const prepared = await step.run({ name: "prepare-purge" }, () =>
              wls("prepare-purge", () =>
                withOrgDbContext(input.orgId, () =>
                  prepareRepositoryDeletionPostgres({
                    orgId: input.orgId,
                    repositoryId: input.repositoryId,
                  }),
                ),
              ),
            )

            logWorkflowMilestone("repository-deletion.prepare-purge.done", {
              repositoryId: input.repositoryId,
              found: prepared.found,
              deletedEvidenceRows: prepared.stats.deletedEvidenceRows,
              claimsDeleted: prepared.stats.claimsDeleted,
            })

            // Mark, purge codesearch while the row exists, delete the row:
            // each one a durable step. A retry after a crash runs the same
            // order, and the row stays until the purge succeeds.
            const { found, deleted } = await deleteRepositoryWithCodesearchData(
              { orgId: input.orgId, repositoryId: input.repositoryId },
              (name, run) => step.run({ name }, () => wls(name, run)),
            )

            return {
              deleted,
              alreadyGone: !found,
            }
          },
        )
      } catch (err: unknown) {
        logWorkflowMilestone("repository-deletion.failed", {
          repositoryId: input.repositoryId,
          error: formatUnknownError(err),
        })
        throw err
      }
      // Null: no row at the start of this run, so an earlier run deletes them.
      if (users)
        await hourlyPasses(step, {
          name: "repository-runs",
          pass: () =>
            deleteRunsNaming({
              orgId: input.orgId,
              id: input.repositoryId,
              users,
            }),
          stillFound:
            "One day after the delete, a workflow run still names the repository",
        })
      logWorkflowMilestone("repository-deletion.complete", {
        repositoryId: input.repositoryId,
        deleted: result.deleted,
        found: !result.alreadyGone,
      })
      return result
    },
  )

/**
 * It deletes the workflow runs that name the repository. A worker of an earlier
 * version does not, so it must not run these runs (as `knowledgePurge`).
 */
export const repositoryDeletion = repositoryDeletionWorkflow("2")

/** The runs that a backend of an earlier version queued, with no version. */
export const repositoryDeletionUnversioned =
  repositoryDeletionWorkflow(undefined)
