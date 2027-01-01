import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import { ingestErrorFields } from "../../domain/ingestion/ingest-telemetry.js"
import type { IngestionV2Input } from "../../domain/ingestion/ingestion-run.js"
import {
  classifyUpgradeFailure,
  isTemporaryFailure,
  recordedFailureReason,
} from "../../domain/upgrades/failure.js"
import {
  type ReingestRepositoryReport,
  reingestedNames,
  UPGRADE_STATUSES,
  type UpgradeBlockedReason,
  upgradeJobId,
} from "../../domain/upgrades/registry.js"
import {
  ingestionRunSpend,
  ingestionRunState,
  isReingestUpgradeKey,
  REINGEST_POLLS,
  REINGEST_REPOSITORY_WORKFLOW_NAME,
  reingestBlock,
  reingestPollSeconds,
  reingestRunKey,
  reingestSource,
  reingestTurn,
  workspaceSourceRepositories,
} from "../../domain/upgrades/reingest.js"
import {
  cancelIngestionRun,
  stopOrphanedReingestRuns,
} from "../../domain/upgrades/stop-orphans.js"
import { plainGitPins } from "../../domain/workspace-sources/plain-git-pin.js"
import { resolveRepositoryReadTip } from "../../domain/workspaces/resolve-revision.js"
import { CODE_FORMAT } from "../../domain/workspaces/workspace-format.js"
import { withWorkspaceWriteContext } from "../../domain/workspaces/write-command.js"
import { PublicError } from "../../lib/public-error.js"
import {
  getWorkspaceUpgradeRow,
  transitionWorkspaceUpgradeRow,
} from "../../models/workspace-upgrades.js"
import {
  getWorkspaceById,
  legacyKnowledgePaths,
} from "../../models/workspaces.js"
import { getLogger } from "../../observability/logger.js"
import {
  PlainGitUrlError,
  plainGitRefusalReason,
  resolvePlainGitTip,
} from "../../services/git/plain-git-remote.js"
import { settledChildren } from "../child-runs.js"
import { enqueueWorkflow } from "../client.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import { enqueueWorkspaceHydrate } from "../enqueue-workspace-hydrate.js"
import { waitWhileIngestionPaused } from "../ingestion-pause.js"
import { isWorkflowControlSignal } from "../isSleepSignal.js"
import { workflowRunEnded } from "../run-ended.js"
import type { IngestStepFailures } from "./ingestion-shard.js"
import { repositoryIngestionV2 } from "./repository-ingestion-v2.js"

export const workspaceUpgradeReingestInputSchema = z
  .object({
    orgId: z.string().min(1),
    workspaceId: z.string().min(1),
    key: z.string().min(1),
  })
  .strict()

type Polls = typeof REINGEST_POLLS

/**
 * OpenWorkflow 0.10 stops a run after 1000 step attempts
 * (`WORKFLOW_STEP_LIMIT` in `openworkflow/dist/worker/step-history.js`,
 * which the package does not export).
 */
const WORKFLOW_STEP_LIMIT = 1000

type Options = {
  /** A test gives short polls. */
  polls?: Partial<Polls>
  /** The step attempts that one run may use. OpenWorkflow stops a run above {@link WORKFLOW_STEP_LIMIT}; a test gives less. */
  stepBudget?: number
}

/**
 * The polls that fit in the step budget of one run. `fixed` is the count of
 * the other step attempts of the run; each poll is one check and one sleep.
 */
function pollBudget(stepBudget: number, fixed: number): number {
  return Math.max(0, Math.floor((stepBudget - fixed) / 2))
}

const sleepFor = (seconds: number) => `${seconds} seconds` as const

const repositoryInputSchema = z
  .object({
    orgId: z.string().min(1),
    workspaceId: z.string().min(1),
    upgradeRunId: z.string().min(1),
    repository: z.string().min(1),
    url: z.string().min(1),
    /** Null for a plain git repository (CTX-815). */
    githubConnectionId: z.string().min(1).nullable(),
    sha: z.string().min(1),
    authorTime: z.string().min(1),
  })
  .strict()

type RepositoryResult = Pick<
  ReingestRepositoryReport,
  "status" | "report" | "runId"
> & { spendUsd: number; spendUnknown: boolean }

const runOutputSchema = z
  .object({
    status: z.enum(["done", "partial", "skipped"]),
    reason: z.string().optional(),
    workspaces: z
      .array(
        z
          .object({
            workspaceId: z.string(),
            partial: z.number(),
            stepFailures: z
              .object({
                timeLimit: z.number().optional(),
                model: z.number().optional(),
                other: z.number().optional(),
                crashLoop: z.number().optional(),
              })
              .optional(),
            refused: z.string().optional(),
            withheld: z
              .array(z.object({ rules: z.array(z.string()) }).passthrough())
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough()

/**
 * One fixed line for the steps that failed after their 3 attempts, with no
 * error text: that text can hold source text. The line names the cause that
 * classifies the failure (CTX-896): a worker crash loop (CTX-971), else a
 * time limit, else a model error, else no cause (a step of the sandbox or of
 * the push). Null when no step failed so.
 */
function stepFailureLine(failures: IngestStepFailures = {}): string | null {
  const count =
    (failures.timeLimit ?? 0) +
    (failures.model ?? 0) +
    (failures.other ?? 0) +
    (failures.crashLoop ?? 0)
  if (!count) return null
  const steps = `${count} ingest ${count === 1 ? "step" : "steps"} failed after 3 attempts`
  if (failures.crashLoop)
    return `${steps}. The worker stopped during a step 3 times (for example, it ran out of memory). Start the re-ingestion again. If it stops again, report it to support.`
  if (failures.timeLimit) return `${steps}. A step reached its time limit.`
  if (failures.model) return `${steps}. The model returned an error.`
  return `${steps}.`
}

/** One fixed line for the files that a publish withheld: no path, which can hold customer text. */
function withheldLine(withheld: ReadonlyArray<{ rules: string[] }>): string {
  const rules = [...new Set(withheld.flatMap((file) => file.rules))].sort()
  const count = withheld.length
  return `${count} ${count === 1 ? "file was" : "files were"} withheld at publish because ${count === 1 ? "it" : "they"} failed the patch validator (rules: ${rules.join(", ")}).`
}

/**
 * The report of one finished ingestion v2 run for the Workspace of the
 * re-ingestion. It reads the result of this Workspace, not the status of
 * the run: a run that skipped the Workspace, or did not reach it, failed
 * for it.
 */
export function runReport(
  state: Extract<Awaited<ReturnType<typeof ingestionRunState>>, { done: true }>,
  workspaceId: string,
): Pick<ReingestRepositoryReport, "status" | "report"> {
  if (state.status !== "completed")
    return {
      status: "failed",
      report: [
        state.status === "canceled"
          ? "The ingestion run was canceled."
          : `The ingestion run failed: ${recordedFailureReason(state.error)}`,
      ],
    }
  const output = runOutputSchema.safeParse(state.output)
  if (!output.success)
    return {
      status: "failed",
      report: ["ctxpipe cannot read the result of the ingestion run."],
    }
  const reason = output.data.reason ? [output.data.reason] : []
  const result = output.data.workspaces?.find(
    (w) => w.workspaceId === workspaceId,
  )
  if (!result)
    return {
      status: "failed",
      report: [
        ...reason,
        "The ingestion run did not publish to this Workspace: the Workspace was not a destination of the run.",
      ],
    }
  if (result.refused !== undefined || result.partial > 0) {
    const failedSteps = stepFailureLine(result.stepFailures)
    return {
      status: "partial",
      report:
        result.refused !== undefined
          ? [result.refused]
          : [
              ...reason,
              ...(failedSteps ? [failedSteps] : []),
              ...(result.withheld?.length
                ? [withheldLine(result.withheld)]
                : []),
            ],
    }
  }
  return { status: "done", report: [] }
}

/**
 * One source repository of a re-ingestion: its own run, so that each
 * repository has its own step budget. It starts the ingestion v2 run at the
 * pinned commit, then reads its state and records its model spend with
 * polls that back off. Nothing caps the spend (ADR-052). The ingestion v2
 * publish is the normal path (ADR-047 broker,
 * `knowledge/` only).
 */
export function defineWorkspaceUpgradeReingestRepository(
  options: Options = {},
) {
  const polls = { ...REINGEST_POLLS, ...options.polls }
  const maxPolls = pollBudget(options.stepBudget ?? WORKFLOW_STEP_LIMIT, 2)
  return defineWorkflow(
    {
      name: REINGEST_REPOSITORY_WORKFLOW_NAME,
      schema: repositoryInputSchema,
    },
    async ({ input: queuedInput, step, run }): Promise<RepositoryResult> => {
      const input = repositoryInputSchema.parse(queuedInput)
      // The approval, or an automatic retry, can come before a pause.
      await waitWhileIngestionPaused(step, input.orgId)
      const runId = await step.run({ name: "start" }, async () => {
        const handle = await enqueueWorkflow(
          repositoryIngestionV2.spec,
          {
            orgId: input.orgId,
            shadow: false,
            source: reingestSource(input),
            sha: input.sha,
            authorTime: input.authorTime,
            // Only this Workspace: the other Workspaces of the repository
            // did not approve a publish.
            destinations: [input.workspaceId],
          } satisfies IngestionV2Input,
          {
            idempotencyKey: reingestRunKey({
              orgId: input.orgId,
              workspaceId: input.workspaceId,
              upgradeRunId: input.upgradeRunId,
              repository: input.repository,
            }),
          },
        )
        // A cancel of the re-ingestion that came during this step found no
        // ingestion run to stop. Stop it here, before it spends. An upgrade
        // run that ended (failed or canceled) also stops it: this run is
        // then an orphan.
        if (
          (await workflowRunEnded(run.id)) ||
          (await workflowRunEnded(input.upgradeRunId))
        )
          await cancelIngestionRun({
            orgId: input.orgId,
            runId: handle.workflowRun.id,
          })
        return handle.workflowRun.id
      })
      for (let poll = 0; ; poll++) {
        const last = poll >= maxPolls
        const result = await step.run(
          { name: `check:${poll}` },
          async (): Promise<RepositoryResult | null> => {
            const state = await ingestionRunState(runId)
            const spend = await ingestionRunSpend(runId)
            const spendUsd = spend.usd
            const spendUnknown = spend.unknown
            if (state.done && state.status === "failed")
              logReingestFailure(
                "ingestion-failed",
                // The run keeps the name and the message of its error.
                Object.assign(new Error(state.error?.message), {
                  name: state.error?.name,
                }),
                { ingestionRunId: runId },
              )
            if (state.done)
              return {
                ...runReport(state, input.workspaceId),
                runId,
                spendUsd,
                spendUnknown,
              }
            if (!last) return null
            await cancelIngestionRun({ orgId: input.orgId, runId })
            return {
              status: "failed",
              runId,
              spendUsd,
              spendUnknown,
              report: [
                "The ingestion run did not finish in the time that the upgrade waits.",
              ],
            }
          },
        )
        if (result) return result
        await step.sleep(
          `wait:${poll}`,
          sleepFor(
            reingestPollSeconds(
              poll,
              polls.firstPollSeconds,
              polls.maxRunPollSeconds,
            ),
          ),
        )
      }
    },
  )
}

export const workspaceUpgradeReingestRepository =
  defineWorkspaceUpgradeReingestRepository()

const plannedSchema = z.union([
  z.object({ blocked: z.string(), note: z.string() }),
  z.object({
    repositories: z.array(
      z.object({
        repository: z.string(),
        url: z.string(),
        githubConnectionId: z.string().nullable(),
        sha: z.string().nullable(),
        /** Why ctxpipe could not read the tip (with no `sha`). */
        tipError: z.string().nullable().optional(),
        /** Done at this commit by an earlier run of this upgrade. */
        done: z
          .object({
            runId: z.string().nullable(),
            spendUsd: z.number(),
            spendUnknown: z.boolean(),
          })
          .nullable(),
        /** The spend of the earlier runs of this upgrade for a repository that is not done. */
        earlierSpendUsd: z.number().optional(),
        /** An earlier run of this upgrade reported its spend as incomplete. */
        earlierSpendUnknown: z.boolean().optional(),
      }),
    ),
  }),
])

/**
 * Log a failure of a re-ingestion. The message of its error can hold the URL
 * of a repository or the output of a command in the sandbox, so the line has
 * only the fields that hold neither, and the text that the user sees.
 */
function logReingestFailure(
  step: "failed" | "ingestion-failed" | "repository-failed" | "tip-failed",
  error: unknown,
  fields: Record<string, string> = {},
) {
  // An error of a workflow run has its class only as its name. A name can
  // hold other text, so only the plain name of a class goes to the log.
  const [errorClass] =
    /^[A-Z][A-Za-z]{0,60}Error$/.exec(
      error instanceof Error ? error.name : "",
    ) ?? []
  getLogger().error("workspace-upgrade-reingest", {
    step: `workspace-upgrade-reingest.${step}`,
    reason: recordedFailureReason(error),
    ...ingestErrorFields(error),
    ...(errorClass ? { errorClass } : {}),
    ...fields,
  })
}

/**
 * The reason of a failed tip read, for the report: the rule that refused a
 * plain git URL (with the protocol rule), the refused access, or the text of
 * ctxpipe for any other error.
 */
function tipErrorText(error: unknown): string {
  if (error instanceof PlainGitUrlError) return plainGitRefusalReason(error)
  logReingestFailure("tip-failed", error)
  return recordedFailureReason(error)
}

/**
 * Check the gates again at the run, and pin each source repository at its
 * default tip. A repository that an earlier run of the row did at the same
 * commit is done: a new start does not pay for it again.
 */
async function planReingest(input: {
  orgId: string
  workspaceId: string
  key: string
}): Promise<z.infer<typeof plannedSchema>> {
  const workspace = await getWorkspaceById(input.workspaceId)
  if (!workspace) throw new PublicError("The Workspace is gone")
  const format = workspace.formatVersion
  if (format !== null && format > CODE_FORMAT)
    throw new PublicError(
      `The Workspace has format ${format}, which is newer than this ctxpipe version.`,
    )
  const blocked = reingestBlock({ ...workspace, format })
  if (blocked) return { blocked: blocked.blockedReason, note: blocked.note }
  const row = await getWorkspaceUpgradeRow(input.workspaceId, input.key)
  const earlier = new Map(
    (row?.upgrade.repositories ?? []).map((r) => [r.repository, r]),
  )
  const env = parseEnv(process.env)
  const repositories = []
  for (const source of await workspaceSourceRepositories(
    input.orgId,
    input.workspaceId,
  )) {
    // A repository that ctxpipe cannot read gets no run; the report names it
    // and the reason. A plain git repository is read with no credential,
    // from a host that passes the plain git rules (CTX-815).
    let tipError: string | null = null
    const tip = await (
      source.githubConnectionId
        ? resolveRepositoryReadTip({
            orgId: input.orgId,
            env,
            remote: {
              url: source.url,
              connectionId: source.githubConnectionId,
            },
          })
        : // The binding of the org repository decides the pin: read it.
          plainGitPins({ orgId: input.orgId, gitUrl: source.url }).then(
            ({ pin }) =>
              // A pinned plain git repository keeps its commit (CTX-1661).
              pin ? { sha: pin } : resolvePlainGitTip(source.url),
          )
    ).catch((error: unknown) => {
      tipError = tipErrorText(error)
      return null
    })
    const sha = tip?.sha ?? null
    if (!sha && !tipError) tipError = "The repository has no default branch."
    const before = earlier.get(source.repository)
    const done =
      sha && before?.status === "done" && before.sha === sha
        ? {
            runId: before.runId,
            spendUsd: before.spendUsd ?? 0,
            spendUnknown: before.spendUnknown === true,
          }
        : null
    repositories.push({
      ...source,
      sha,
      tipError,
      done,
      // A run that ctxpipe or the user starts again adds to the spend.
      ...(!done && before?.spendUsd
        ? { earlierSpendUsd: before.spendUsd }
        : {}),
      ...(!done && before?.spendUnknown ? { earlierSpendUnknown: true } : {}),
    })
  }
  return { repositories }
}

/**
 * Build the re-ingestion workflow. A test gives short polls and a child
 * workflow with its own options.
 *
 * One run handles one re-ingestion row that an owner or admin started
 * (status `queued`, ADR-053 section 5). It claims the row, checks the gates
 * again, and pins each GitHub source repository at its default tip. Then it
 * waits while an ingestion run of one of its source repositories can publish
 * to the Workspace (`reingestTurn`, CTX-895). Re-ingestion has no throttle of
 * its own (ADR-052, revision 2026-11-25). It runs one child run for each
 * repository, all at the same time (`workspace-upgrade-reingest-repository`),
 * so that each repository has its own step budget, and it records the report
 * of each repository when its run ends. It records the model spend of each
 * run, and nothing caps it (ADR-052). The row is `completed` when each repository is `done`
 * for this Workspace, else `failed` with the other repositories; the
 * operator can start it again. The next run skips each repository that is
 * done at the same commit.
 */
export function defineWorkspaceUpgradeReingest(
  options: Options & {
    repository?: ReturnType<typeof defineWorkspaceUpgradeReingestRepository>
  } = {},
) {
  const polls = { ...REINGEST_POLLS, ...options.polls }
  const stepBudget = options.stepBudget ?? WORKFLOW_STEP_LIMIT
  const repositoryWorkflow =
    options.repository ?? workspaceUpgradeReingestRepository
  const maxRepositories = Math.max(0, Math.floor((stepBudget - 5 - 2) / 2))
  return defineWorkflow(
    {
      name: "workspace-upgrade-reingest",
      schema: workspaceUpgradeReingestInputSchema,
    },
    async ({ input: queuedInput, step, run }) => {
      const input = workspaceUpgradeReingestInputSchema.parse(queuedInput)
      if (!isReingestUpgradeKey(input.key))
        throw new Error(`Unknown re-ingestion key ${input.key}`)
      const { orgId, workspaceId, key } = input
      return withWorkspaceWriteContext(
        { ...input, jobId: upgradeJobId(workspaceId, key) },
        "workspace-upgrade-reingest",
        async () => {
          const claimed = await step.run({ name: "claim" }, async () => {
            if (
              await transitionWorkspaceUpgradeRow({
                workspaceId,
                key,
                from: [UPGRADE_STATUSES.queued],
                to: UPGRADE_STATUSES.running,
                workflowRunId: run.id,
                failureReason: null,
              })
            )
              return { ok: true, status: UPGRADE_STATUSES.running }
            const row = await getWorkspaceUpgradeRow(workspaceId, key)
            return {
              ok:
                row?.status === UPGRADE_STATUSES.running &&
                row.workflowRunId === run.id,
              status: row?.status ?? null,
            }
          })
          if (!claimed.ok) return { started: false, status: claimed.status }
          type Fields = Omit<
            Parameters<typeof transitionWorkspaceUpgradeRow>[0],
            "workspaceId" | "key" | "from" | "ownerRunId"
          >
          const transition = async (name: string, fields: Fields) => {
            const before = fields.upgrade?.repositories
              ? reingestedNames(
                  (await getWorkspaceUpgradeRow(workspaceId, key))?.upgrade,
                )
              : []
            const moved = await transitionWorkspaceUpgradeRow({
              workspaceId,
              key,
              from: [UPGRADE_STATUSES.running],
              ownerRunId: run.id,
              ...fields,
            })
            // A repository that becomes done in this step replaces its
            // main-era knowledge. Hydrate projects the revision again, so
            // that the overlay of that repository goes (the publish
            // hydrate can come first).
            // Known limit: `before` comes from this step. If the step stops
            // after the transition and before the enqueue, the retry sees
            // no new done mark and queues no reproject. Then the main-era
            // knowledge of that repository stays in the projection until
            // the next hydrate of the Workspace (a push or a reproject).
            if (
              moved &&
              reingestedNames(moved.upgrade).some(
                (name) => !before.includes(name),
              ) &&
              (await legacyKnowledgePaths(workspaceId)).size
            )
              await enqueueWorkspaceHydrate(
                { orgId, workspaceId },
                getLogger(),
                {
                  idempotencyKey: (revision) =>
                    `legacy-overlay:${workspaceId}:${run.id}:${name}:${revision.sha}`,
                  reproject: true,
                },
              )
            return moved
          }
          const record = (name: string, fields: Fields) =>
            step.run({ name }, async () => {
              await transition(name, fields)
              return { started: true, status: fields.to }
            })
          /**
           * Record a failed run. A temporary cause (`isTemporaryFailure`)
           * gets one automatic retry with no agent (CTX-896): the row goes
           * back to `queued` with an `autoRetry` record, and one new run
           * starts. A row that has the record already failed once more, so it
           * becomes `failed` and the card shows.
           */
          const recordFailure = (name: string, fields: Fields) =>
            step.run({ name }, async () => {
              const current = await getWorkspaceUpgradeRow(workspaceId, key)
              const retry = current?.upgrade.autoRetry
              const enqueueRetry = async (approvedAt: string) => {
                try {
                  await enqueueWorkspaceUpgradeReingest({
                    orgId,
                    workspaceId,
                    key,
                    approvedAt,
                  })
                  return { started: true, status: UPGRADE_STATUSES.queued }
                } catch (error) {
                  // As a start by the user: no row stays `queued` with no
                  // run. The retry did not start, so the record goes.
                  getLogger().error(
                    error instanceof Error ? error : new Error(String(error)),
                    {
                      step: "upgrade-auto-retry",
                      workspaceId,
                      key,
                    },
                  )
                  await transitionWorkspaceUpgradeRow({
                    workspaceId,
                    key,
                    from: [UPGRADE_STATUSES.queued],
                    to: UPGRADE_STATUSES.failed,
                    autoRetryOf: run.id,
                    upgrade: { autoRetry: undefined },
                    failureReason: fields.failureReason,
                  })
                  return { started: false, status: UPGRADE_STATUSES.failed }
                }
              }
              // An earlier attempt of this step queued the row, and then
              // stopped before it queued the run. The key makes a second
              // queue of the same approval return the same run.
              if (
                current?.status === UPGRADE_STATUSES.queued &&
                retry?.failedRunId === run.id &&
                current.upgrade.approvedAt
              )
                return enqueueRetry(current.upgrade.approvedAt)
              // Only the reports of this run: the reports on the row can be
              // of an earlier run.
              const failure = {
                status: UPGRADE_STATUSES.failed,
                failureReason: fields.failureReason ?? null,
                repositories: fields.upgrade?.repositories,
              }
              if (!retry && isTemporaryFailure(failure)) {
                const approvedAt = new Date().toISOString()
                const queued = await transition(name, {
                  ...fields,
                  to: UPGRADE_STATUSES.queued,
                  upgrade: {
                    ...fields.upgrade,
                    approvedAt,
                    autoRetry: { failedRunId: run.id },
                  },
                  workflowRunId: null,
                  failureReason: null,
                })
                if (!queued) return { started: false, status: null }
                getLogger().info("upgrade-auto-retry", {
                  workspaceId,
                  key,
                  code: classifyUpgradeFailure(failure)?.code,
                  failedRunId: run.id,
                })
                return enqueueRetry(approvedAt)
              }
              await transition(name, fields)
              return { started: true, status: fields.to }
            })
          try {
            const planned = plannedSchema.parse(
              await step.run({ name: "plan" }, () =>
                planReingest({ orgId, workspaceId, key }),
              ),
            )
            if ("blocked" in planned)
              return record("record-blocked", {
                to: UPGRADE_STATUSES.blocked,
                upgrade: {
                  blockedReason: planned.blocked as UpgradeBlockedReason,
                  note: planned.note,
                },
              })
            // Refuse at the start, not halfway: the run has 5 fixed steps
            // and 2 for each repository, and it needs one poll of its turn (2 steps).
            if (planned.repositories.length > maxRepositories)
              throw new PublicError(
                `The Workspace has ${planned.repositories.length} source repositories. One re-ingestion run handles at most ${maxRepositories}. Remove some source repositories, then start it again.`,
              )
            const reports: ReingestRepositoryReport[] =
              planned.repositories.map((r) => ({
                repository: r.repository,
                sha: r.sha,
                runId: r.done?.runId ?? null,
                status: r.done ? "done" : r.sha ? "pending" : "failed",
                report: r.done
                  ? ["An earlier run did this commit."]
                  : r.sha
                    ? []
                    : [
                        `ctxpipe cannot read the default branch of the repository.${r.tipError ? ` ${r.tipError}` : ""}`,
                      ],
                ...(r.done
                  ? {
                      spendUsd: r.done.spendUsd,
                      ...(r.done.spendUnknown ? { spendUnknown: true } : {}),
                    }
                  : r.earlierSpendUsd || r.earlierSpendUnknown
                    ? {
                        spendUsd: r.earlierSpendUsd ?? 0,
                        ...(r.earlierSpendUnknown
                          ? { spendUnknown: true }
                          : {}),
                      }
                    : {}),
              }))
            await record("record-plan", {
              to: UPGRADE_STATUSES.running,
              upgrade: {
                repositories: reports,
                note: undefined,
              },
            })
            // The other steps: claim, plan, record-plan, one child and one
            // record for each repository, the last record, and record-error.
            // The step names of the turn keep `slot`, so that a run that an
            // earlier release started finds its finished steps.
            const maxTurnPolls = pollBudget(
              stepBudget,
              7 + 2 * planned.repositories.length,
            )
            let waitedSince: string | null = null
            for (let poll = 0; ; poll++) {
              const turn = await step.run(
                { name: `slot:${poll}` },
                async () => {
                  await stopOrphanedReingestRuns()
                  return reingestTurn({
                    orgId,
                    workspaceId,
                    sourceUrls: planned.repositories
                      .filter((r) => r.sha && !r.done)
                      .map((r) => r.url),
                  })
                },
              )
              if ("turn" in turn) {
                if (waitedSince)
                  await record("record-turn", {
                    to: UPGRADE_STATUSES.running,
                    upgrade: { waitingForSlot: undefined },
                  })
                break
              }
              if (!waitedSince) {
                waitedSince = await step.run(
                  { name: "record-wait" },
                  async () => {
                    const since = new Date().toISOString()
                    await transitionWorkspaceUpgradeRow({
                      workspaceId,
                      key,
                      from: [UPGRADE_STATUSES.running],
                      to: UPGRADE_STATUSES.running,
                      ownerRunId: run.id,
                      upgrade: {
                        waitingForSlot: { reason: turn.wait, since },
                      },
                    })
                    return since
                  },
                )
              }
              if (poll >= maxTurnPolls)
                // A long wait is not temporary: the other ingestion run still
                // runs. So it gets no automatic retry.
                return record("record-no-slot", {
                  to: UPGRADE_STATUSES.failed,
                  failureReason: `${turn.wait} The re-ingestion waited too long for its turn. Start it again.`,
                  upgrade: { repositories: reports, waitingForSlot: undefined },
                })
              await step.sleep(
                `wait-slot:${poll}`,
                sleepFor(
                  reingestPollSeconds(
                    poll,
                    polls.firstPollSeconds,
                    polls.maxTurnPollSeconds,
                  ),
                ),
              )
            }
            // The repositories run at the same time (ADR-052, revision
            // 2026-11-25). Each one records its report when its run ends. A
            // repository that an earlier run did keeps its spend in the
            // report. A repository run that still runs parks this run, and
            // the end of each child wakes it.
            const runRepository = async (index: number) => {
              const source = planned.repositories[index]
              const report = reports[index]
              if (!source?.sha || !report || report.status === "done") return
              const result: RepositoryResult = await step
                .runWorkflow(
                  repositoryWorkflow.spec,
                  {
                    orgId,
                    workspaceId,
                    upgradeRunId: run.id,
                    repository: source.repository,
                    url: source.url,
                    githubConnectionId: source.githubConnectionId,
                    sha: source.sha,
                    authorTime: run.createdAt.toISOString(),
                  },
                  { name: `repository:${index}` },
                )
                .catch((error: unknown) => {
                  if (isWorkflowControlSignal(error)) throw error
                  logReingestFailure("repository-failed", error)
                  return {
                    status: "failed" as const,
                    runId: null,
                    spendUsd: 0,
                    spendUnknown: false,
                    report: [
                      `The repository run failed: ${recordedFailureReason(error)}`,
                    ],
                  }
                })
              Object.assign(report, {
                status: result.status,
                runId: result.runId,
                report: result.spendUnknown
                  ? [
                      ...result.report,
                      "Spend unknown: a model step reported no usage, so the spend counts only the known part.",
                    ]
                  : result.report,
                spendUsd: (report.spendUsd ?? 0) + result.spendUsd,
                ...(result.spendUnknown ? { spendUnknown: true } : {}),
              })
              await record(`record-run:${index}`, {
                to: UPGRADE_STATUSES.running,
                upgrade: { repositories: reports },
              })
            }
            // Only control signals reject: each other error is a report.
            settledChildren(
              await Promise.allSettled(
                planned.repositories.map((_, index) => runRepository(index)),
              ),
            )
            // Only a run that published all of its work to this Workspace
            // is done. A `partial` or `skipped` repository fails the row.
            const failed = reports.filter((r) => r.status !== "done")
            if (failed.length)
              return recordFailure("record-failed", {
                to: UPGRADE_STATUSES.failed,
                failureReason: `The re-ingestion did not finish for ${failed.map((r) => r.repository).join(", ")}. Start it again.`,
                upgrade: { repositories: reports },
              })
            return record("record-completed", {
              to: UPGRADE_STATUSES.completed,
              upgrade: { repositories: reports },
            })
          } catch (error) {
            if (isWorkflowControlSignal(error)) throw error
            logReingestFailure("failed", error, { upgradeKey: key })
            return recordFailure("record-error", {
              to: UPGRADE_STATUSES.failed,
              failureReason: recordedFailureReason(error),
            })
          }
        },
      )
    },
  )
}

export const workspaceUpgradeReingest = defineWorkspaceUpgradeReingest()

/** Queue the run of a started re-ingestion row. A second queue of the same start returns the same run. */
export async function enqueueWorkspaceUpgradeReingest(input: {
  orgId: string
  workspaceId: string
  key: string
  approvedAt: string
}): Promise<void> {
  await enqueueWorkflow(
    workspaceUpgradeReingest.spec,
    { orgId: input.orgId, workspaceId: input.workspaceId, key: input.key },
    {
      idempotencyKey: `${upgradeJobId(input.workspaceId, input.key)}:${input.approvedAt}`,
    },
  )
}
