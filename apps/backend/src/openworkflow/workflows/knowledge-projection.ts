import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { organizationExists } from "../../domain/organization-admin.js"
import {
  resolveRepositoryReadTip,
  workspaceGitRead,
} from "../../domain/workspaces/resolve-revision.js"
import { workspaceRootPath } from "../../domain/workspaces/root-path.js"
import { withSandboxLockIfFree } from "../../domain/workspaces/sandbox-lock-store.js"
import { cleanUpKnowledgePlane } from "../../knowledge-plane/cleanup.js"
import { planeModelsReachable } from "../../knowledge-plane/model-settings.js"
import { projectKnowledgePlane } from "../../knowledge-plane/writer.js"
import { createKnowledgeStore } from "../../knowledge-store/knowledge-store.js"
import {
  deleteBranchHead,
  KNOWLEDGE_PROJECTION_WORKFLOW_NAME,
  listBranchHeads,
  readyKnowledgeHeads,
} from "../../models/knowledge-state.js"
import { getWorkspaceById } from "../../models/workspaces.js"
import { enqueueWorkflow } from "../client.js"
import { StepCrashLoopError, withCrashLoopGuard } from "../crash-loop.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { withLoggedStepAttempt } from "../withLoggedStepAttempt.js"
import { knowledgeMaintenance } from "./knowledge-maintenance.js"
import { orgPurgeQueued } from "./knowledge-purge.js"

/**
 * The ClickHouse projection of the knowledge plane (ADR-067), for each org
 * (CTX-1712). The hydrate queues one run after it releases the
 * Workspace hydrate lock. Thus a ClickHouse outage does not stop the old
 * stack, and both stacks stay current (ADR-069 decision 9).
 *
 * A run applies the tip that the Workspace wants when the step starts, not
 * the SHA of its trigger. Thus queued runs merge (ADR-067 decision 3): a
 * later run of an applied tip returns `current`, and an earlier run never
 * moves `last_sha` back. Its own lease lets one run of a Workspace run at a
 * time, for all its branches (ADR-071 decision 7).
 *
 * A run is for one branch (`branch`; absent: the default branch). The
 * default branch gets a full tree, each other branch an overlay (ADR-071
 * decision 3). A branch that Git no longer has loses its head, and the
 * cleanup of the same run deletes its tree rows (decision 10). Only a run
 * of the default branch queues maintenance (decision 9). The first run of a
 * new default branch (a rename) queues a run of each other branch, so that
 * each overlay gets the merge base with it (decision 11).
 *
 * An infrastructure error throws in the step, and the worker logs it. The
 * step retries from the same `last_sha`, and the next run starts from it too
 * (ADR-067 decision 8). When the outage is longer than the retries, the run
 * fails, and the next hydrate of the Workspace queues a new run. Until then,
 * the lag alert shows it (ADR-067 decision 11), and a read of the branch
 * gives the failure. A throttle of the embedding provider does not fail the
 * step while the provider answers: the embedding client paces its requests
 * and waits (`embedTexts`, CTX-1777).
 */
const knowledgeProjectionWorkflow = (version: string | undefined) =>
  defineWorkflow(
    {
      name: KNOWLEDGE_PROJECTION_WORKFLOW_NAME,
      version,
      schema: z
        .object({
          orgId: z.string().min(1),
          workspaceId: z.string().min(1),
          /** The branch of the run; absent: the default branch. */
          branch: z.string().min(1).optional(),
          /**
           * Rebuild the tree of the default branch in full from Git
           * (`rebuildKnowledgePlane`, ADR-067 decision 8). Ignored for another
           * branch.
           */
          rebuild: z.boolean().optional(),
        })
        .strict(),
      // With the run id, so that the error of a failed step attempt names
      // its run (CTX-1777).
      logFields: (input, run) => ({
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        workflowRunId: run.id,
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.rebuild ? { rebuild: true } : {}),
      }),
    },
    async ({ input, step, run }) => {
      // A projection that stops its worker (out of memory) leaves its step
      // attempt `running`, and the next worker claims the run again: one run
      // stopped a production worker about 80 times (CTX-1616). After
      // MAX_CRASHED_STEP_ATTEMPTS such stops, the guard ends the step with the
      // count, and the run fails below, with no step retry. The next hydrate or
      // push queues a new run, which has its own count.
      const stepName = "project-knowledge-plane"
      // Generic, so that the step output type is the type of the body or the
      // crash-loop count, with no written type for the body. Each failed
      // attempt logs its error (CTX-1777): OpenWorkflow keeps it only in its
      // step rows.
      const withProjectionGuard =
        <T>(fn: () => Promise<T>) =>
        () =>
          withCrashLoopGuard<T | { crashLoop: number }>(
            run.id,
            stepName,
            () =>
              withLoggedStepAttempt(
                stepName,
                {
                  workflow: KNOWLEDGE_PROJECTION_WORKFLOW_NAME,
                  orgId: input.orgId,
                },
                fn,
              ),
            (error) => ({ crashLoop: error.crashes }),
          )
      const project = (lockSignal: AbortSignal) =>
        step.run(
          {
            name: stepName,
            retryPolicy: {
              initialInterval: "10s",
              backoffCoefficient: 2,
              maximumInterval: "5m",
              maximumAttempts: 6,
            },
          },
          withProjectionGuard(async () => {
            lockSignal.throwIfAborted()
            // The gates before Workspace content goes to the embedding
            // provider and to ClickHouse. A run can wait for a long time, so it
            // checks them again at each attempt.
            if (!(await orgIsLive(input.orgId))) return null
            // Model settings that cannot serve the plane (CTX-1712): the
            // Workspace must not become ready, because its reads could not
            // embed the query. The worker logs this once at start.
            if (!planeModelsReachable()) return null
            const env = parseEnv(process.env)
            const workspace = await withOrgDbContext(input.orgId, () =>
              getWorkspaceById(input.workspaceId, input.orgId),
            )
            // A Workspace that is gone, or that has no tip yet: its hydrate
            // queues a run when it has one.
            if (!workspace?.desiredSha || !workspace.desiredDefaultBranch)
              return null
            const key = { orgId: input.orgId, workspaceId: input.workspaceId }
            const defaultBranch = workspace.desiredDefaultBranch
            const branch = input.branch ?? defaultBranch
            const isDefault = branch === defaultBranch
            const remote = {
              url: workspace.workspaceRepositoryUrl,
              connectionId: workspace.githubConnectionId,
            }
            // The tip of a branch that is not the default branch comes from
            // Git; null when Git no longer has the branch.
            const tip = isDefault
              ? workspace.desiredSha
              : ((
                  await resolveRepositoryReadTip({
                    orgId: input.orgId,
                    env,
                    remote,
                    branch,
                  })
                )?.sha ?? null)
            const before = (
              await readyKnowledgeHeads(input.orgId, [input.workspaceId])
            ).get(input.workspaceId)
            const store = createKnowledgeStore(env.CLICKHOUSE_URL)
            try {
              // A removed branch loses its head. The head of the default
              // branch of the reads stays until a run of the new default
              // branch moves its own head (a rename).
              const summary = tip
                ? await projectKnowledgePlane({
                    ...key,
                    remote: workspaceGitRead({
                      orgId: input.orgId,
                      env,
                      remote,
                    }),
                    root: workspaceRootPath(workspace),
                    branch,
                    tip,
                    defaultTip: isDefault ? null : workspace.desiredSha,
                    store,
                    observedAt: new Date(),
                    rebuild: input.rebuild,
                  })
                : before?.branch === branch
                  ? { mode: "waiting" as const }
                  : await deleteBranchHead({ ...key, branch }).then(() => ({
                      mode: "deleted" as const,
                    }))
              // Under the same lease, so that no run uses a file version
              // while the cleanup deletes it (ADR-071 decision 10).
              await cleanUpKnowledgePlane({ ...key, store, now: new Date() })
              // After a run of the default branch: each other branch whose
              // overlay is not on this branch (after a rename, or the earlier
              // default branch itself) needs the merge base with it, and each
              // branch that waits for a base gets its run. The rows say it,
              // so a retry of this step queues them too.
              const after = (
                await readyKnowledgeHeads(input.orgId, [input.workspaceId])
              ).get(input.workspaceId)
              const others =
                isDefault && after?.branch === branch
                  ? (await listBranchHeads(key))
                      .filter(
                        (row) =>
                          row.branch !== branch &&
                          (row.runStatus === "waiting" ||
                            row.baseBranch !== branch),
                      )
                      .map((row) => row.branch)
                  : []
              return { tip, isDefault, summary, others }
            } finally {
              await store.close()
            }
          }),
        )
      // A run that finds the lease busy sleeps and tries again. A sleeping run
      // holds no worker slot, so the runs that queue during a ClickHouse outage
      // do not take the slots of the hydrate. The run that gets the lease
      // reads the newest tip, so a later run often only finds `current`.
      const projectIfFree = () =>
        withSandboxLockIfFree(
          input.orgId,
          `knowledge-projection:${input.workspaceId}`,
          project,
        )
      // The lease row needs the organization row (a foreign key). A run of a
      // deleted org ends here and writes nothing: the Workspace rows of a
      // deleted org stay (see `knowledgePurge`).
      if (
        !(await step.run({ name: "find-organization" }, () =>
          orgIsLive(input.orgId),
        ))
      )
        return null
      let locked = await projectIfFree()
      for (let wait = 0; locked.busy; wait++) {
        await step.sleep(`await-knowledge-lease-${wait}`, "1 minute")
        locked = await projectIfFree()
      }
      const applied = locked.value
      if (!applied) return null
      if ("crashLoop" in applied)
        throw new StepCrashLoopError(stepName, applied.crashLoop)
      const { tip, isDefault, others } = applied
      if (others.length > 0)
        await step.run({ name: "enqueue-branch-projections" }, async () => {
          for (const branch of others)
            await enqueueWorkflow(
              knowledgeProjection.spec,
              { orgId: input.orgId, workspaceId: input.workspaceId, branch },
              {
                idempotencyKey: `knowledge-projection:${input.workspaceId}:${branch}:${tip}`,
              },
            )
        })
      if (!isDefault || !tip) return applied
      // Also after a `current` result: a retry after a stop between
      // `completeKnowledgeRun` and the step output gives `current`. The key
      // queues one job for each tip.
      await step.run({ name: "enqueue-knowledge-maintenance" }, async () => {
        await enqueueWorkflow(
          knowledgeMaintenance.spec,
          {
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            sha: tip,
          },
          {
            idempotencyKey: `knowledge-maintenance:${input.workspaceId}:${tip}`,
          },
        )
      })
      return applied
    },
  )

/**
 * True while the org can get knowledge plane content: its organization row
 * is there, and no delete of the org queued its purge (`orgPurgeQueued`).
 */
async function orgIsLive(orgId: string): Promise<boolean> {
  return (await organizationExists(orgId)) && !(await orgPurgeQueued(orgId))
}

/**
 * The version of the plane with no flag (CTX-1712). A worker of an earlier
 * version has only the run with no version, so it does not run these runs:
 * OpenWorkflow gives the run back to the queue with no limit on the
 * retries, until a worker of this version takes it. Else, during a rolling
 * deploy, an old worker could end a run of the deploy backfill with its old
 * default of the flag (`off`), and project nothing.
 */
export const knowledgeProjection = knowledgeProjectionWorkflow("2")

/**
 * The runs that a worker of an earlier version queued, with no version (the
 * hydrate of an old worker during a rolling deploy). A worker of this
 * version runs them with the same body.
 */
export const knowledgeProjectionUnversioned =
  knowledgeProjectionWorkflow(undefined)
