import { trace } from "@opentelemetry/api"
import { z } from "zod"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { githubRepositoriesWithoutAccess } from "../../domain/workspace-sources/github-access.js"
import { applySourceLimit } from "../../domain/workspace-sources/source-limit.js"
import { shouldSkipCommitProjection } from "../../domain/workspaces/commit-activity.js"
import {
  inNoAccessState,
  resolveLinkedReadRevision,
  resolveWorkspaceReadRevision,
} from "../../domain/workspaces/resolve-revision.js"
import {
  type ProjectionState,
  type WorkspaceRevision,
} from "../../domain/workspaces/revision.js"
import { normalizeWorkspaceRepositoryUrl } from "../../domain/workspaces/slug.js"
import {
  desiredProjectionRevision,
  servedSha,
  shouldEnqueueCronHydrate,
} from "../../domain/workspaces/tip-resolve.js"
import { withFormatWriteGate } from "../../domain/workspaces/workspace-format.js"
import {
  destroySandboxesForWorkspace,
  jobSandboxesDueForDestroy,
} from "../../domain/workspaces/workspace-sandbox-cleanup.js"
import {
  cleanUpWorkspaceIngestRefs,
  cleanUpWorkspaceWriteRefs,
} from "../../domain/workspaces/write-broker.js"
import { resumePausedWriteJobs } from "../../domain/workspaces/write-job-resume.js"
import {
  nextPersistedWriteProbe,
  probeWorkspaceWriteAccess,
} from "../../domain/workspaces/write-status.js"
import {
  olderProjectionCode,
  otherVectorSpace,
} from "../../knowledge-plane/change-set.js"
import { orgHasRecentIngestionRun } from "../../models/ingestion-runs.js"
import { defaultCaseDuplicates } from "../../models/knowledge-state.js"
import {
  billingIsOn,
  isIngestionPaused,
} from "../../models/organization-plan.js"
import { getWorkspaceCommitProjection } from "../../models/workspace-commits.js"
import { listUnfinishedHydrateShas } from "../../models/workspace-hydrate-runs.js"
import { failStoppedUpgradeRun } from "../../models/workspace-upgrades.js"
import {
  claimPausedWriteJob,
  ensureOrgFirstWorkspace,
  getWorkspaceById,
  listOrgLinkedRepositories,
  listOrgWorkspaces,
  listPausedWriteJobs,
  persistWriteStatus,
  projectionFromWorkspace,
  reconcileStaleWriteJobs,
} from "../../models/workspaces.js"
import { log } from "../../observability/logger.js"
import { planeEmbeddingConfig } from "../../retrieval/embeddings/textEmbeddings.js"
import { getGithubRepoWriteView } from "../../routes/webhooks/github/github-workspace-tip.js"
import { GitRemoteAccessError } from "../../services/git/clone-tree.js"
import {
  type PlainGitHost,
  plainGitHostOf,
} from "../../services/git/plain-git-hosts.js"
import { enqueueWorkflow } from "../client.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { enqueueRepositoryIngestionWorkflow } from "../enqueue-repository-ingestion.js"
import { enqueueWorkspaceCommitProjection } from "../enqueue-workspace-commit-projection.js"
import { enqueueWorkspaceHydrate } from "../enqueue-workspace-hydrate.js"
import { enqueueWorkspaceIndex } from "../enqueue-workspace-index.js"
import {
  type EnqueueWorkspaceWriteCommitInput,
  enqueueWorkspaceWriteCommit,
  enqueueWriteJob,
} from "../enqueue-workspace-write-commit.js"
import { resumePausedIngestion } from "../ingestion-pause.js"
import { scheduleSweepBackstop } from "./conversation-sandbox-sweep.js"
import { knowledgeProjection } from "./knowledge-projection.js"
import { workspaceCaseMerge } from "./workspace-case-merge.js"

/** A Workspace in the no-access state reads its remote again after this, or after a retry, a reconnect, or a write probe that reads the repository. */
const NO_ACCESS_RETRY_MS = 6 * 60 * 60 * 1000

function remoteHost(url: string): string {
  return URL.canParse(url) ? new URL(url).host : "local"
}

function tipJobKey(revision: WorkspaceRevision, hour: string): string {
  return `${revision.workspaceId}:${revision.generation}:${revision.defaultBranch}:${revision.sha}:${hour}`
}

const workspaceTipCheckInputSchema = z.object({
  orgId: z.string().min(1),
  /**
   * The UTC hour (`YYYY-MM-DDTHH`) that the retry keys hold. The hourly
   * schedule (`workspace-tip-check-schedule`) gives the hour of its run. A
   * webhook or a lifecycle event does not give it, so the check uses the
   * current hour. A test gives it, so that its keys do not depend on the
   * clock.
   */
  hour: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}$/)
    .optional(),
})

export const workspaceTipCheck = defineWorkflow(
  { name: "workspace-tip-check", schema: workspaceTipCheckInputSchema },
  async ({ input }) => {
    const env = parseEnv(process.env as Record<string, string | undefined>)
    const org = await getSystemDb().query.organizations.findFirst({
      where: { id: { eq: input.orgId } },
    })
    if (!org) throw new Error(`Organization not found: ${input.orgId}`)
    return withOrgIdContext({ id: org.id, slug: org.slug }, async () => {
      await withOrgDbContext(input.orgId, () =>
        ensureOrgFirstWorkspace(input.orgId),
      )
      const workspaces = await withOrgDbContext(input.orgId, () =>
        listOrgWorkspaces(input.orgId),
      )
      const quietLog = { error: () => undefined }
      const writeStatusById = new Map<string, string>()
      /** The Workspaces whose repository GitHub gave in this check. */
      const readable = new Set<string>()
      const writeCommitsToEnqueue: EnqueueWorkspaceWriteCommitInput[] = []
      /** The Workspaces whose stored write access changed, as `id:status`. */
      const writeAccessChanges: string[] = []
      for (const workspace of workspaces) {
        const probe = await probeWorkspaceWriteAccess({
          workspaceRepositoryUrl: workspace.workspaceRepositoryUrl,
          githubConnectionId: workspace.githubConnectionId,
          orgId: input.orgId,
          fetchWriteView: (args) =>
            getGithubRepoWriteView({
              ...args,
              env,
            }),
        })
        if (probe.defaultBranch !== null) readable.add(workspace.id)
        const write = nextPersistedWriteProbe({
          currentStatus: workspace.writeStatus,
          probe,
        })
        const claimed = await withOrgDbContext(input.orgId, async () => {
          // An upgrade run that stopped without its result shows as
          // `failed`. The upgrades read writes nothing, so this check does it.
          await failStoppedUpgradeRun(workspace.id)
          if (!write) return []
          if (!(await persistWriteStatus(workspace, write, input.orgId)))
            return []
          // The scan reads the stored status to block or open the upgrades,
          // so a change in write access must queue the scan again.
          if (write.writeStatus !== workspace.writeStatus)
            writeAccessChanges.push(`${workspace.id}:${write.writeStatus}`)
          // The format gate is on top of the stored probe result.
          const gated = withFormatWriteGate({
            ...write,
            formatVersion: workspace.formatVersion,
          })
          writeStatusById.set(workspace.id, gated.writeStatus)
          if (gated.writeStatus !== "writable") return []
          const pending: EnqueueWorkspaceWriteCommitInput[] = []
          // A job that stays `queued` or `running` for an hour lost its run,
          // or its run ended and nothing recorded that. Record a failed run
          // on the job, and pause a job that has no run, so that the resume
          // step below queues it again with its own id.
          await reconcileStaleWriteJobs(
            workspace,
            new Date(Date.now() - 60 * 60 * 1000),
          )
          await resumePausedWriteJobs({
            orgId: input.orgId,
            workspaceId: workspace.id,
            writeStatus: probe.writeStatus,
            desiredGeneration: workspace.desiredGeneration,
            desiredWorkspaceUrl: workspace.workspaceRepositoryUrl,
            jobs: await listPausedWriteJobs(workspace.id),
            claim: claimPausedWriteJob,
            enqueue: async (args) => {
              pending.push(args)
              return { started: true }
            },
            log: quietLog,
          })
          return pending
        })
        writeCommitsToEnqueue.push(...claimed)
      }
      for (const args of writeCommitsToEnqueue) {
        await enqueueWorkspaceWriteCommit(args, quietLog)
      }
      if (writeAccessChanges.length) {
        // Import at the admission boundary: the scan module queues this
        // workflow.
        const { enqueueWorkspaceUpgradeScan } =
          await import("./workspace-upgrade-scan.js")
        // The hour and the changes make the key: the same change in the
        // same hour queues no second scan, so the tip check of that scan
        // cannot loop.
        await enqueueWorkspaceUpgradeScan({
          orgId: input.orgId,
          trigger: `write-access:${input.hour ?? new Date().toISOString().slice(0, 13)}:${writeAccessChanges.join(",")}`,
        })
      }
      const updated: Array<{
        workspaceId: string
        resolvedTip: string
        revision: WorkspaceRevision
      }> = []
      const startedAt = new Date()
      const noAccess = new Set<string>()
      let linkedNoAccess = 0
      const skipWithoutAccess = (
        error: unknown,
        target: { workspaceId: string; linkId?: string; url: string },
      ): void => {
        if (!(error instanceof GitRemoteAccessError)) throw error
        log.warn({
          event: "workspace_tip_check_no_access",
          workspaceId: target.workspaceId,
          linkId: target.linkId,
          repositoryHost: remoteHost(target.url),
          status: error.status,
        })
      }
      for (const workspace of workspaces) {
        // GitHub gave the repository in this check, so access is back.
        if (
          inNoAccessState(workspace) &&
          !readable.has(workspace.id) &&
          startedAt.getTime() - workspace.updatedAt.getTime() <
            NO_ACCESS_RETRY_MS
        ) {
          noAccess.add(workspace.id)
          continue
        }
        const resolved = await resolveWorkspaceReadRevision({
          orgId: input.orgId,
          workspaceId: workspace.id,
          env,
          refresh: true,
        }).catch((error: unknown) => {
          skipWithoutAccess(error, {
            workspaceId: workspace.id,
            url: workspace.workspaceRepositoryUrl,
          })
          noAccess.add(workspace.id)
          return null
        })
        if (
          resolved &&
          (resolved.revision.sha !== workspace.desiredSha ||
            resolved.revision.defaultBranch !== workspace.desiredDefaultBranch)
        )
          updated.push({
            workspaceId: workspace.id,
            resolvedTip: resolved.revision.sha,
            revision: resolved.revision,
          })
      }
      const unfinishedHydrates = await listUnfinishedHydrateShas(input.orgId)
      const planeHeads = await defaultCaseDuplicates(input.orgId)
      const embedding = planeEmbeddingConfig()
      const hour = input.hour ?? startedAt.toISOString().slice(0, 13)
      // The knowledge export of main-era data is upgrade step 1. It goes
      // only through the upgrade pull request that an owner or admin opens
      // (ADR-053), so the tip check never writes it to the default branch.
      for (const workspace of workspaces) {
        if (noAccess.has(workspace.id)) continue
        const row = await getWorkspaceById(workspace.id)
        const projection: ProjectionState = row
          ? projectionFromWorkspace(row)
          : { kind: "absent" }
        const desired = desiredProjectionRevision(projection)
        // An earlier run can store the tip in `desired_sha` and then fail
        // before it queues the hydrate. Thus compare `desired_sha` with the
        // served SHA, not the tip with `desired_sha`. A hydrate of the same
        // SHA that is not finished blocks a second one. The key names the
        // served SHA, the desired SHA and the UTC hour, so a failed or stale
        // pair is queued again at most once an hour. A Workspace whose access
        // is back adds the time of its failure, so that a second loss in the
        // same hour also loads the files again. A failed index waits
        // longer after each check (`failedPhaseRetryDue`).
        const accessReturned = inNoAccessState(workspace)
        if (
          desired &&
          !unfinishedHydrates.has(`${workspace.id}:${desired.sha}`) &&
          (servedSha(projection, desired) !== desired.sha ||
            // The remote answered above, so access is back. Only a hydrate
            // clears the no-access error, also when the tip did not move.
            accessReturned ||
            shouldEnqueueCronHydrate({
              projection,
              retry: {
                hour,
                failedAt: row?.hydratePhases?.index?.failure?.at,
              },
            }))
        ) {
          // A run can also fail after it stores the tip and before it queues
          // the index job below. Queue it again with the same rule and hour
          // as the hydrate. When the hydrate publishes, it queues the index
          // itself.
          if (
            servedSha(projection, desired) !== desired.sha &&
            !updated.some((item) => item.workspaceId === workspace.id)
          ) {
            await enqueueWorkspaceIndex(
              { orgId: input.orgId, revision: { ...desired, access: "read" } },
              quietLog,
              {
                idempotencyKey: `workspace-tip-index:${tipJobKey(desired, hour)}`,
              },
            )
          }
          await enqueueWorkspaceHydrate(
            { orgId: input.orgId, workspaceId: workspace.id },
            { error: () => undefined },
            {
              idempotencyKey: (revision) =>
                `workspace-tip-hydrate:${revision.workspaceId}:${revision.generation}:${revision.defaultBranch}:${servedSha(projection, revision) ?? "none"}:${revision.sha}:${hour}${accessReturned ? `:${workspace.updatedAt.getTime()}` : ""}`,
            },
          )
        }
        // A case duplicate at the tip that the knowledge plane projected
        // (CTX-1697), for example from a direct commit of a person or an
        // outside agent. The reads show one copy without a repair. The
        // repair commits the copies that need no person, and a pull request
        // merges two edited copies. One of each for each tip.
        const plane = planeHeads.get(workspace.id)
        const caseDuplicates =
          desired && plane?.sha === desired.sha
            ? (plane.caseDuplicates ?? 0)
            : 0
        if (caseDuplicates > 0 && desired) {
          // One event for each Workspace: the fields of the wide event of
          // the run would keep only the last one. A count only: the paths
          // can be customer content.
          log.info({
            event: "workspace_tip_check_case_duplicates",
            workspaceId: workspace.id,
            caseDuplicates,
          })
          if (
            workspace.githubConnectionId &&
            (writeStatusById.get(workspace.id) ?? workspace.writeStatus) ===
              "writable"
          ) {
            await enqueueWriteJob(
              {
                orgId: input.orgId,
                workspaceId: workspace.id,
                jobId: `wjob_case_${workspace.id}_${desired.sha.slice(0, 12)}`,
                kind: "case_repair",
              },
              quietLog,
            )
            await enqueueWorkflow(
              workspaceCaseMerge.spec,
              { orgId: input.orgId, workspaceId: workspace.id },
              {
                idempotencyKey: `workspace-case-merge:${workspace.id}:${desired.sha}`,
              },
            )
          }
        }
        // A head at the tip with the vectors of another embedding model,
        // for example after an upgrade from Titan Text Embeddings V2
        // (CTX-1785), or with the rows of an earlier projection code, which
        // do not have what the new code adds (the files of `file_history`).
        // The search questions get vectors of the current model, and no new
        // commit may come, so queue the projection, at most once an hour:
        // its run rebuilds the Workspace in full, and it embeds only new
        // content.
        if (
          desired &&
          plane?.sha === desired.sha &&
          (otherVectorSpace(plane.projectionVersion, embedding) ||
            olderProjectionCode(plane.projectionVersion))
        )
          await enqueueWorkflow(
            knowledgeProjection.spec,
            { orgId: input.orgId, workspaceId: workspace.id },
            {
              idempotencyKey: `knowledge-tip-rebuild:${workspace.id}:${desired.sha}:${hour}`,
            },
          )
        // A run can also fail after it stores the tip and before it queues
        // the commit projection job below. A hydrate that it queued can then
        // publish the tip, so the check above does not apply. Thus compare
        // the commit projection with `desired_sha`, and queue it again at
        // most once an hour.
        if (
          desired &&
          !updated.some((item) => item.workspaceId === workspace.id)
        ) {
          const commits = await getWorkspaceCommitProjection(workspace.id)
          if (
            !shouldSkipCommitProjection({
              headSha: commits?.headSha ?? null,
              desiredSha: desired.sha,
              status: commits?.backfillStatus ?? "pending",
            })
          )
            await enqueueWorkspaceCommitProjection(
              { orgId: input.orgId, workspaceId: workspace.id },
              quietLog,
              {
                idempotencyKey: `workspace-tip-commits:${tipJobKey(desired, hour)}`,
              },
            )
        }
      }
      for (const item of updated) {
        const row = workspaces.find(
          (workspace) => workspace.id === item.workspaceId,
        )
        if (row) {
          await enqueueWorkspaceIndex(
            {
              orgId: input.orgId,
              revision: item.revision,
            },
            { error: () => undefined },
          )
          await enqueueWorkspaceCommitProjection(
            { orgId: input.orgId, workspaceId: row.id },
            { error: () => undefined },
          )
        }
      }
      // A GitHub source records the repositories that its connection cannot
      // read (`out_of_access`). Skip them until a new check finds access.
      const withoutAccess = await githubRepositoriesWithoutAccess({
        orgId: input.orgId,
        env,
        now: startedAt,
      })
      await applySourceLimit(input.orgId)
      const ingestionPaused = await isIngestionPaused(input.orgId)
      // Billing can stop to apply to the organization during a pause, with no
      // plan request to wake the held runs. The limit applies first.
      if (billingIsOn() && !ingestionPaused)
        await resumePausedIngestion(input.orgId)
      // A pause of ingestion also holds the new commits of the linked
      // repositories. The first check after the pause finds them.
      const linked = ingestionPaused
        ? []
        : await withOrgDbContext(input.orgId, () =>
            listOrgLinkedRepositories(input.orgId),
          )
      const connected = new Set<PlainGitHost>()
      for (const host of new Set(
        linked.flatMap((row) => plainGitHostOf(row.gitUrl) ?? []),
      ))
        if ((await host.connections(input.orgId)).length) connected.add(host)
      let linkedUpdated = 0
      for (const row of linked) {
        if (
          withoutAccess.has(
            `${row.workspaceId} ${normalizeWorkspaceRepositoryUrl(row.gitUrl)}`,
          )
        ) {
          linkedNoAccess += 1
          continue
        }
        const resolved = await resolveLinkedReadRevision({
          orgId: input.orgId,
          linkId: row.id,
          env,
        }).catch((error: unknown) => {
          // A rate limit or an outage of a host must not stop the check of
          // the other repositories. The next check reads this one again.
          if (
            plainGitHostOf(row.gitUrl) &&
            !(error instanceof GitRemoteAccessError)
          ) {
            log.warn({
              event: "workspace_tip_check_host_failed",
              workspaceId: row.workspaceId,
              linkId: row.id,
              message: error instanceof Error ? error.message : String(error),
            })
            return null
          }
          skipWithoutAccess(error, {
            workspaceId: row.workspaceId,
            linkId: row.id,
            url: row.gitUrl,
          })
          linkedNoAccess += 1
          return null
        })
        if (!resolved?.changed) continue
        linkedUpdated += 1
        await enqueueWorkspaceIndex(
          {
            orgId: input.orgId,
            revision: resolved.revision.owner,
            linked: resolved.revision,
          },
          quietLog,
        )
        // The Workspace index ingests only a repository with no index. The
        // webhook of a host is optional, so a push that it did not report starts
        // the ingestion here, for an org that connected the host.
        const host = plainGitHostOf(row.gitUrl)
        if (host && connected.has(host))
          await enqueueRepositoryIngestionWorkflow(
            {
              orgId: input.orgId,
              repositoryId: resolved.revision.repositoryId,
            },
            quietLog,
          )
      }
      // A no-access read is an expected state, not a span error.
      trace.getActiveSpan()?.setAttributes({
        "ctxpipe.tip_check.no_access_workspaces": noAccess.size,
        "ctxpipe.tip_check.no_access_linked": linkedNoAccess,
      })
      const now = new Date()
      // Restart the sandbox sweep chain if it was ever lost: one sweep for
      // each org and hour, however many checks run (CTX-1305).
      await scheduleSweepBackstop(input.orgId, new Date(`${hour}:00:00.000Z`))
      const idleJobs = jobSandboxesDueForDestroy({
        workspaces: workspaces.map((row) => ({
          id: row.id,
          lastJobAt: row.lastJobAt,
        })),
        now,
      })
      for (const workspaceId of idleJobs) {
        await destroySandboxesForWorkspace(workspaceId, "job")
      }
      // Stale run-scoped ingest refs (ADR-052), only for an org with an
      // ingestion v2 run in the last 7 days. A failure here must not fail the
      // tip check; the next check tries again.
      if (
        await orgHasRecentIngestionRun(
          input.orgId,
          new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        )
      )
        for (const workspace of workspaces) {
          if (
            !workspace.githubConnectionId ||
            noAccess.has(workspace.id) ||
            (writeStatusById.get(workspace.id) ?? workspace.writeStatus) !==
              "writable"
          )
            continue
          await cleanUpWorkspaceIngestRefs(
            { orgId: input.orgId, workspaceId: workspace.id, now },
            env,
          ).catch((error: unknown) => {
            log.warn({
              event: "workspace_ingest_ref_cleanup_failed",
              workspaceId: workspace.id,
              message: error instanceof Error ? error.message : String(error),
            })
          })
        }
      // The job refs of finished and failed write jobs (CTX-1235). The
      // `complete` step deletes the refs of a job that lands its write; this
      // check deletes what a failed run or a failed deletion left, in each
      // writable Workspace, so the refs go also after a long access outage.
      // A failure here must not fail the tip check; the next check tries
      // again.
      for (const workspace of workspaces) {
        if (
          !workspace.githubConnectionId ||
          noAccess.has(workspace.id) ||
          (writeStatusById.get(workspace.id) ?? workspace.writeStatus) !==
            "writable"
        )
          continue
        await cleanUpWorkspaceWriteRefs(
          { orgId: input.orgId, workspaceId: workspace.id },
          env,
        ).catch((error: unknown) => {
          log.warn({
            event: "workspace_write_ref_cleanup_failed",
            workspaceId: workspace.id,
            message: error instanceof Error ? error.message : String(error),
          })
        })
      }
      return { updated: updated.length, linkedUpdated }
    })
  },
)
