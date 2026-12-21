/**
 * The nitro sandbox provider (ADR-082): one isolated ECS task for each agent
 * session, taken from a pool of blank, started tasks. The backend and the
 * worker are the brokers.
 *
 * - The pool loop (`poolTick`, each second) admits the `starting` tasks
 *   that run, drops the unclaimed tasks that stopped, replaces a pool task
 *   10 minutes before the end of its URLs, and starts new pool tasks.
 * - A session claims a `ready` row in one statement (`claimPoolTask`). Just
 *   before the config holds a credential, the broker checks again that the
 *   start marker is not there, that the task runs, and that the claim is
 *   still its own; else it discards the task and takes another. It writes
 *   the config object with `If-None-Match: *`, waits for the start marker,
 *   deletes the config, and waits for the first channel poll of the
 *   session. All of this ends 30 s after the claim (the handoff deadline),
 *   and the broker records the handoff. Each failure after the write fails
 *   the session. A session that finds the pool empty waits for the next
 *   admission (one start path).
 * - The lifecycle sweep (`sweepAgentTasks`, each minute) stops each agent
 *   task with no row, each `starting` row after 5 minutes, and each claimed
 *   task that stopped, whose handoff has no record after its deadline, or
 *   whose session reached 8 hours. It fails the session of each such
 *   claimed row.
 *
 * Only the broker that moves a claimed row to `failing` cleans up its
 * session, in four recorded steps (the vault, the config, the channel and
 * the task), and the row stays until each step succeeded. Each session has
 * a run vault of its own, named by its random session id. A broker that
 * knows that its session ended deletes that vault at once, before any
 * Postgres step.
 *
 * The session's command channel (CTX-2088) is the `NitroChannel` of the
 * caller.
 */
import { randomBytes } from "node:crypto"

import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from "@aws-sdk/client-ecs"
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda"
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import type {
  SandboxCapabilities,
  SandboxHandle,
  SandboxProvider,
} from "@tanstack/ai-sandbox"
import { z } from "zod"

import {
  addPoolWait,
  admitPoolTask,
  claimedPoolTask,
  claimPoolTask,
  deletePoolTask,
  deletePoolWait,
  deletePoolWaitsBefore,
  insertStartingPoolTasks,
  listPoolTasks,
  markPoolTaskFailing,
  markPoolTaskHandedOff,
  deleteCleanedPoolTask,
  listUnrevokedPoolTasks,
  poolTaskExists,
  recordPoolTaskVaultRevoked,
  type PoolTask,
  recordPoolTaskCleaned,
  recordPoolTaskStart,
  releasePoolTaskCleanup,
  takePoolTaskCleanup,
} from "../../models/agent-sandbox-pool.js"
import { log } from "../../observability/logger.js"
import {
  type AgentVaultAccess,
  deleteRunVault,
  openRunVault,
  type RunVault,
  runVaultName,
} from "./agent-vault.js"
import {
  AGENT_CONFIG_MAX_BYTES,
  AGENT_CONFIG_URL_ENV,
  AGENT_EXIT_CODE,
  AGENT_SANDBOX_CONTAINER_NAME,
  AGENT_SESSION_MAX_MS,
  AGENT_START_MARKER_URL_ENV,
  type AgentConfig,
  agentConfigSchema,
} from "./nitro-contract.js"

/** The command channel of the sessions (CTX-2088). */
export type NitroChannel = {
  /**
   * Mints the bearer token of the session, adds the callback rule of the
   * channel to the run vault, and records the session. Gives the URL of the
   * channel route for the config object.
   */
  open(input: {
    vault: Pick<RunVault, "addRules">
    sessionId: string
  }): Promise<{ channelUrl: string }>
  /** The commands, files and ports of the session, through its channel. */
  handle(sessionId: string): SandboxHandle
  /**
   * The time of the first channel poll of the session, from the clock of
   * the server that took the poll. Undefined before that poll.
   */
  firstPoll(sessionId: string): Promise<Date | undefined>
  /** Ends the channel of the session. */
  close(sessionId: string): Promise<void>
}

/**
 * A claim that failed after the config write, or that a sweep failed. The
 * broker that moved the row to `failing` cleans up the task, the config, the
 * channel and the vault; when no broker moved it yet, the sweep does.
 */
class SessionFailedError extends Error {
  constructor(cause: unknown) {
    super("The config handoff of the agent session failed", { cause })
    this.name = "SessionFailedError"
  }
}

/** The collaborators that fail a session. */
type NitroServices = { channel: NitroChannel; vaultAccess: AgentVaultAccess }

/** Where the agent tasks run, and how the broker starts one. */
type NitroTarget = {
  ecs: ECSClient
  s3: S3Client
  bucket: string
  cluster: string
  /** The family of the agent task definition. */
  taskFamily: string
  /** The count of `ready` and `starting` tasks with no waiting session. */
  poolSize: number
  /**
   * Starts one agent task with these URLs. Gives the task ARN. `taskKey` is
   * the idempotency token of a `RunTask` call.
   */
  startTask: (input: {
    configUrl: string
    startMarkerUrl: string
    taskKey: string
  }) => Promise<string>
}

/**
 * The agent tasks of this deploy, from its settings. Throws when a setting
 * is missing, so a nitro deploy without them fails closed. A preview sets
 * `AGENT_SANDBOX_RUN_FUNCTION` (its start Lambda); hosted sets the capacity
 * provider, the subnet and the security group of its `RunTask` call. The
 * pool size is 1 when it is not set.
 */
export function nitroTarget(): NitroTarget {
  const env = process.env
  const setting = (name: string) => {
    const value = env[name]?.trim()
    if (!value)
      throw new Error(
        `Nitro agent sandboxes are unavailable: ${name} is not set`,
      )
    return value
  }
  const cluster = setting("AGENT_SANDBOX_CLUSTER")
  const taskFamily = setting("AGENT_SANDBOX_TASK_FAMILY")
  const poolSize = Number(env.AGENT_SANDBOX_POOL_SIZE?.trim() || "1")
  if (!Number.isInteger(poolSize) || poolSize < 0)
    throw new Error("AGENT_SANDBOX_POOL_SIZE must be a whole number, 0 or more")
  // Short time limits: a stalled call must not hold back a sweep, whose
  // other steps revoke the vaults of failed sessions.
  const requestHandler = {
    connectionTimeout: 3_000,
    requestTimeout: 10_000,
    throwOnRequestTimeout: true,
  }
  const ecs = new ECSClient({ requestHandler })
  const functionName = env.AGENT_SANDBOX_RUN_FUNCTION?.trim()
  return {
    ecs,
    // No SDK retry: a retried config write whose first answer was lost can
    // write the config again after the sweep deleted it. Each caller tries
    // again by itself (the HEAD polls, the sweep).
    s3: new S3Client({
      maxAttempts: 1,
      requestChecksumCalculation: "WHEN_REQUIRED",
      requestHandler,
    }),
    bucket: setting("AGENT_SANDBOX_BUCKET"),
    cluster,
    taskFamily,
    poolSize,
    startTask: functionName
      ? lambdaStarter({
          // A retry after a lost answer would start a second task with the
          // same URLs.
          lambda: new LambdaClient({ maxAttempts: 1 }),
          functionName,
        })
      : runTaskStarter({
          ecs,
          cluster,
          taskFamily,
          capacityProvider: setting("AGENT_SANDBOX_CAPACITY_PROVIDER"),
          subnet: setting("AGENT_SANDBOX_SUBNET"),
          securityGroup: setting("AGENT_SANDBOX_SECURITY_GROUP"),
        }),
  }
}

/** The URLs of a pool task end 5 hours after their signing at most. */
const URL_LIFETIME_S = 5 * 3600
/** A pool task is replaced this long before the end of its URLs. */
const URL_MARGIN_MS = 10 * 60_000
/** The sweep stops a `starting` task after this time. */
const START_LIMIT_MS = 5 * 60_000
/** A session waits this long for a pool task. */
const CLAIM_WAIT_MS = 3 * 60_000
/**
 * The handoff ends this long after the claim: the task reads its config,
 * puts its start marker and polls its channel before it. It is one deadline
 * for the broker and the sweep: after it, the broker accepts nothing, and
 * the sweep fails each claim with no recorded handoff.
 */
const HANDOFF_MS = 30_000
/**
 * Each ECS and S3 call of the broker ends after this time, its answer body
 * included, so a stalled call never holds back a sweep.
 */
const callLimit = () => ({ abortSignal: AbortSignal.timeout(10_000) })
/** The session vault outlives the 8-hour end of its session by this much. */
const VAULT_MARGIN_MS = 10 * 60_000

/**
 * The run-task call of the hosted broker. The only overrides are the two
 * URLs in the env of the agent container: never a task role, an execution
 * role or a command. The task gets the security group of the agent
 * sessions and no other group, in the agent task subnet, with no public
 * address (ADR-082, decision 5).
 */
function runTaskStarter(input: {
  ecs: ECSClient
  cluster: string
  taskFamily: string
  capacityProvider: string
  subnet: string
  securityGroup: string
}): NitroTarget["startTask"] {
  return async ({ configUrl, startMarkerUrl, taskKey }) => {
    const response = await input.ecs.send(
      new RunTaskCommand({
        cluster: input.cluster,
        taskDefinition: input.taskFamily,
        count: 1,
        capacityProviderStrategy: [
          { capacityProvider: input.capacityProvider },
        ],
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: [input.subnet],
            securityGroups: [input.securityGroup],
            assignPublicIp: "DISABLED",
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: AGENT_SANDBOX_CONTAINER_NAME,
              environment: [
                { name: AGENT_CONFIG_URL_ENV, value: configUrl },
                { name: AGENT_START_MARKER_URL_ENV, value: startMarkerUrl },
              ],
            },
          ],
        },
        enableExecuteCommand: false,
        clientToken: taskKey,
      }),
      callLimit(),
    )
    const taskArn = response.tasks?.[0]?.taskArn
    if (!taskArn)
      throw new Error(
        `ECS started no agent task: ${(response.failures ?? [])
          .map((failure) => failure.reason ?? "no reason")
          .join(", ")}`,
      )
    return taskArn
  }
}

/**
 * The start of a task on a preview: the broker runs unmerged code, so it
 * has no `ecs:RunTask` right. A fixed Lambda of the preview runs the task
 * with the fixed network settings, and its only input is the two URLs
 * (CTX-2087).
 */
function lambdaStarter(input: {
  lambda: LambdaClient
  functionName: string
}): NitroTarget["startTask"] {
  return async ({ configUrl, startMarkerUrl }) => {
    const response = await input.lambda.send(
      new InvokeCommand({
        FunctionName: input.functionName,
        InvocationType: "RequestResponse",
        Payload: JSON.stringify({ configUrl, startMarkerUrl }),
      }),
    )
    if (response.FunctionError)
      throw new Error(
        `The start function of the agent task failed: ${response.FunctionError}`,
      )
    const answer = z
      .object({ taskArn: z.string().startsWith("arn:") })
      .safeParse(JSON.parse(new TextDecoder().decode(response.Payload)))
    if (!answer.success)
      throw new Error("The start function of the agent task gave no task ARN")
    return answer.data.taskArn
  }
}

/** The S3 keys of the objects of a task. */
function objectKeys(taskKey: string) {
  return { config: `${taskKey}/config.json`, startMarker: `${taskKey}/start` }
}

/**
 * Signs the two URLs of a pool task with credentials that the broker
 * fetches just now: an SDK refreshes its cached credentials only 5 to 15
 * minutes before their end (ADR-082, decision 6 (a)), and a new provider
 * chain has no cache. The URLs end 5 hours after the signing, or at the end
 * of the credentials when that is earlier.
 */
async function signTaskUrls(
  target: NitroTarget,
  taskKey: string,
): Promise<{ configUrl: string; startMarkerUrl: string; expiresAt: Date }> {
  const credentials = await fromNodeProviderChain()()
  const signedAt = Date.now()
  const expiresIn = Math.min(
    URL_LIFETIME_S,
    credentials.expiration
      ? Math.floor((credentials.expiration.getTime() - signedAt) / 1000)
      : URL_LIFETIME_S,
  )
  if (expiresIn <= URL_MARGIN_MS / 1000)
    throw new Error("The credentials of the broker end too soon to sign")
  const signer = new S3Client({
    region: await target.s3.config.region(),
    credentials,
    // A checksum in a PUT URL would be the one of an empty body.
    requestChecksumCalculation: "WHEN_REQUIRED",
  })
  const Bucket = target.bucket
  const keys = objectKeys(taskKey)
  const configUrl = await getSignedUrl(
    signer,
    new GetObjectCommand({ Bucket, Key: keys.config }),
    { expiresIn },
  )
  const startMarkerUrl = await getSignedUrl(
    signer,
    new PutObjectCommand({ Bucket, Key: keys.startMarker, IfNoneMatch: "*" }),
    { expiresIn, signableHeaders: new Set(["if-none-match"]) },
  )
  return {
    configUrl,
    startMarkerUrl,
    expiresAt: new Date(signedAt + expiresIn * 1000),
  }
}

function agentContainer(task: Task) {
  return task.containers?.find(
    (container) => container.name === AGENT_SANDBOX_CONTAINER_NAME,
  )
}

/** The task runs, and it has the agent container with no exit code. */
function isRunning(task: Task | undefined): boolean {
  const container = task && agentContainer(task)
  return (
    task?.lastStatus === "RUNNING" &&
    container !== undefined &&
    container.exitCode === undefined
  )
}

/** The task ARNs of the rows that have one. */
function taskArnsOf(rows: PoolTask[]): string[] {
  return rows.flatMap((row) => (row.taskArn ? [row.taskArn] : []))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The alarm of a start marker that another party put (ADR-081). */
function logStartMarkerTaken(taskKey: string) {
  log.error({ step: "agent.sandbox.start_marker_taken", taskKey })
}

function logCleanupFailed(taskKey: string, cleanup: string, error: unknown) {
  log.error({ step: "agent-sandbox.cleanup-failed", cleanup, taskKey, error })
}

/** The tasks by ARN. A task that ECS does not know is not in the map. */
async function describeTasks(
  target: NitroTarget,
  taskArns: string[],
): Promise<Map<string, Task>> {
  const tasks = new Map<string, Task>()
  for (let i = 0; i < taskArns.length; i += 100) {
    const response = await target.ecs.send(
      new DescribeTasksCommand({
        cluster: target.cluster,
        tasks: taskArns.slice(i, i + 100),
      }),
      callLimit(),
    )
    for (const task of response.tasks ?? [])
      if (task.taskArn) tasks.set(task.taskArn, task)
  }
  return tasks
}

/**
 * Stops a task. A failed stop only logs: with no row, the sweep stops the
 * task later.
 */
async function stopTask(
  target: NitroTarget,
  taskArn: string | null,
  reason: string,
): Promise<void> {
  if (!taskArn) return
  await target.ecs
    .send(
      new StopTaskCommand({ cluster: target.cluster, task: taskArn, reason }),
      callLimit(),
    )
    .catch((error: unknown) =>
      log.error({ step: "agent-sandbox.stop-failed", taskArn, error }),
    )
}

/**
 * Deletes the config object of a task. Throws when the delete fails. S3
 * answers a delete of a missing key with success.
 */
async function deleteConfig(
  target: NitroTarget,
  taskKey: string,
): Promise<void> {
  await target.s3.send(
    new DeleteObjectCommand({
      Bucket: target.bucket,
      Key: objectKeys(taskKey).config,
    }),
    callLimit(),
  )
}

type CleanupStep = PoolTask["cleaned"][number]

/** A cleanup step that does not end in this time failed. */
const CLEANUP_STEP_MS = 10_000

/** The result of `work`, or a failure when it does not end in time. */
async function withinLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Moves a claimed row to `failing` for the broker with `token`, and logs
 * the cause. Gives the row, or null when another broker moved it first (or,
 * with `handoffMs`, when the handoff has a record or its deadline did not
 * pass on the database clock).
 */
async function failSession(
  row: PoolTask,
  cause: string,
  options: {
    token: string
    task?: Task
    cleaned?: CleanupStep[]
    handoffMs?: number
  },
): Promise<PoolTask | null> {
  const failing = await markPoolTaskFailing(row.id, options)
  if (!failing) return null
  if (
    options.task &&
    agentContainer(options.task)?.exitCode === AGENT_EXIT_CODE.startMarkerTaken
  )
    logStartMarkerTaken(row.taskKey)
  log.warn({
    step: "agent-sandbox.session-failed",
    taskKey: row.taskKey,
    cause,
  })
  return failing
}

/** Deletes the vault of a session that ended. Gives false when it failed. */
async function revokeVault(
  services: NitroServices,
  sessionId: string,
): Promise<boolean> {
  try {
    await withinLimit(
      deleteRunVault(services.vaultAccess, runVaultName(sessionId)),
      CLEANUP_STEP_MS,
    )
    return true
  } catch (error) {
    log.error({
      step: "agent-sandbox.cleanup-failed",
      cleanup: "vault",
      sessionId,
      error,
    })
    return false
  }
}

/**
 * Cleans up the session of a `failing` row whose cleanup lease the broker
 * with `token` holds: the config (none after a handoff that ended: the
 * broker deleted it), the channel and the task. The vault has its own step
 * with no lease (`revokeVault`). Each step has a time limit and runs also
 * when another step fails, and the row records each step that succeeded,
 * so a retry does only the others. The row goes when each step, the vault
 * too, has a record; else the lease ends, and the next sweep tries again.
 * A broker that no longer holds the lease stops before its next step.
 */
async function cleanUpSession(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  token: string,
): Promise<void> {
  const { sessionId, taskArn } = row
  const leaseEnd = row.cleanupUntil?.getTime() ?? 0
  const steps = {
    config: () =>
      row.handedOffAt ? Promise.resolve() : deleteConfig(target, row.taskKey),
    channel: () =>
      sessionId ? services.channel.close(sessionId) : Promise.resolve(),
    task: async () => {
      if (!taskArn) return
      // A task that ECS no longer knows, or that stopped, needs no stop.
      const task = (await describeTasks(target, [taskArn])).get(taskArn)
      if (!task || task.lastStatus === "STOPPED") return
      await target.ecs.send(
        new StopTaskCommand({
          cluster: target.cluster,
          task: taskArn,
          reason: "The agent session ended",
        }),
        callLimit(),
      )
    },
  }
  let done = true
  for (const step of ["config", "channel", "task"] as const) {
    if (row.cleaned.includes(step)) continue
    if (Date.now() >= leaseEnd) return
    try {
      await withinLimit(steps[step](), CLEANUP_STEP_MS)
    } catch (error) {
      done = false
      logCleanupFailed(row.taskKey, step, error)
      continue
    }
    // Another broker took the lease: it does the other steps.
    if (!(await recordPoolTaskCleaned(row.id, token, step))) return
  }
  if (!done || !(await deleteCleanedPoolTask(row.id, token)))
    await releasePoolTaskCleanup(row.id, token)
}

/**
 * Ends a session that this broker knows to have ended (a failed handoff,
 * `destroy`): its vault goes at once, before any Postgres step, so that a
 * Postgres failure keeps no credential working. Then the row moves to
 * `failing` with the steps done, and the broker cleans up the rest. When
 * the move fails, the sweep does the rest.
 */
async function endSession(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  input: { sessionId: string; cause: string; cleaned: CleanupStep[] },
): Promise<void> {
  const cleaned = [...input.cleaned]
  if (await revokeVault(services, input.sessionId)) cleaned.push("vault")
  const token = randomBytes(16).toString("hex")
  const failing = await failSession(row, input.cause, { token, cleaned })
  if (failing) await cleanUpSession(target, services, failing, token)
}

/**
 * Starts one task for each new `starting` row. A row whose start fails is
 * deleted; the next tick tries again.
 */
async function refill(target: NitroTarget): Promise<void> {
  const rows = await insertStartingPoolTasks({
    poolSize: target.poolSize,
    waitsSince: new Date(Date.now() - CLAIM_WAIT_MS),
  })
  await Promise.all(
    rows.map(async (row) => {
      try {
        const urls = await signTaskUrls(target, row.taskKey)
        const taskArn = await target.startTask({
          ...urls,
          taskKey: row.taskKey,
        })
        await recordPoolTaskStart({
          id: row.id,
          taskArn,
          urlExpiresAt: urls.expiresAt,
        })
      } catch (error) {
        log.error({ step: "agent-sandbox.start-failed", error })
        await deletePoolTask(row.id, "starting")
      }
    }),
  )
}

/**
 * One pass of the pool loop. Only the unclaimed rows: the sweep checks the
 * claimed ones. Each change of a row names the state that the pass read, so
 * a row that a session claimed in the meantime stays as it is. An unclaimed
 * row never had a config object.
 */
export async function poolTick(target: NitroTarget): Promise<void> {
  const rows = await listPoolTasks(["starting", "ready"])
  const tasks = await describeTasks(target, taskArnsOf(rows))
  const dueAt = Date.now() + URL_MARGIN_MS
  for (const row of rows) {
    if (!row.taskArn) continue
    const task = tasks.get(row.taskArn)
    if (row.state === "starting") {
      // ECS can answer MISSING just after the start: the sweep stops a
      // `starting` row after its time limit.
      if (task?.lastStatus === "STOPPED")
        await deletePoolTask(row.id, "starting")
      else if (isRunning(task)) await admitPoolTask(row.id)
    } else if (!isRunning(task)) {
      // A stop of a pool task deletes its row.
      if (await deletePoolTask(row.id, "ready"))
        await stopTask(target, row.taskArn, "The pool task does not run")
    } else if (row.urlExpiresAt && row.urlExpiresAt.getTime() <= dueAt) {
      if (await deletePoolTask(row.id, "ready"))
        await stopTask(
          target,
          row.taskArn,
          "The URLs of the pool task end soon",
        )
    }
  }
  await refill(target)
}

/** The ARNs of the running and starting tasks of the agent family. */
async function listAgentTasks(target: NitroTarget): Promise<string[]> {
  const arns: string[] = []
  const seen = new Set<string>()
  let nextToken: string | undefined
  for (let page = 0; ; page += 1) {
    if (page === 100)
      throw new Error("ListTasks of the agent tasks passed 100 pages")
    const response = await target.ecs.send(
      new ListTasksCommand({
        cluster: target.cluster,
        family: target.taskFamily,
        desiredStatus: "RUNNING",
        nextToken,
      }),
      callLimit(),
    )
    arns.push(...(response.taskArns ?? []))
    if (!response.nextToken) return arns
    if (seen.has(response.nextToken))
      throw new Error("ListTasks of the agent tasks repeated a page token")
    seen.add(response.nextToken)
    nextToken = response.nextToken
  }
}

/** Runs one step of the sweep. A failed step only logs. */
async function sweepStep(name: string, work: () => Promise<void>) {
  try {
    await work()
  } catch (error) {
    log.error({ step: `agent-sandbox.sweep-${name}-failed`, error })
  }
}

/**
 * One pass of the lifecycle sweep (ADR-082, decision 2): no task stays
 * without an owner, and no session stays on a task that does not serve it.
 * The steps go in this order, so that no other work holds back the
 * revocation of a vault:
 *
 * 1. Move each claimed row whose session must fail to `failing`.
 * 2. Delete the vault of each `failing` row with no vault record. This
 *    needs no lease, so it also covers a broker that stopped after its move.
 * 3. Clean up the other steps of each `failing` row, under a lease.
 * 4. Stop the `starting` tasks after their time limit and the tasks with no
 *    row.
 *
 * Each step, and each row in it, runs also when another one fails.
 */
export async function sweepAgentTasks(
  target: NitroTarget,
  services: NitroServices,
): Promise<void> {
  const now = Date.now()
  const token = randomBytes(16).toString("hex")

  await sweepStep("claimed", async () =>
    sweepClaimed(target, await listPoolTasks(["claimed"]), now, token),
  )

  await sweepStep("revoke", async () => {
    for (const row of await listUnrevokedPoolTasks())
      await sweepStep("revoke", async () => {
        if (row.sessionId && (await revokeVault(services, row.sessionId)))
          await recordPoolTaskVaultRevoked(row.id)
      })
  })

  await sweepStep("cleanup", async () => {
    for (const row of await listPoolTasks(["failing"]))
      await sweepStep("cleanup", async () => {
        const taken = await takePoolTaskCleanup(row.id, token)
        if (taken) await cleanUpSession(target, services, taken, token)
      })
  })

  // The tasks before the rows: a row exists before its task starts, so each
  // task that a row owns is in the rows that come after.
  let listed: string[] | undefined
  await sweepStep("list", async () => {
    listed = await listAgentTasks(target)
  })
  const rows = await listPoolTasks(["starting", "ready", "claimed", "failing"])

  for (const row of rows)
    if (
      row.state === "starting" &&
      row.startedAt.getTime() < now - START_LIMIT_MS
    )
      await sweepStep("starting", async () => {
        if (await deletePoolTask(row.id, "starting"))
          await stopTask(
            target,
            row.taskArn,
            "The pool task did not start in time",
          )
      })

  await sweepStep("orphans", async () => {
    if (!listed) return
    const ownedArns = new Set(taskArnsOf(rows))
    // The broker writes the ARN to the row just after the start answers, so
    // only a task older than a minute with no row has no owner.
    for (const [arn, task] of await describeTasks(
      target,
      listed.filter((arn) => !ownedArns.has(arn)),
    ))
      if (task.createdAt && task.createdAt.getTime() < now - 60_000)
        await stopTask(target, arn, "The agent task has no pool row")
  })

  await deletePoolWaitsBefore(new Date(now - CLAIM_WAIT_MS))
}

/**
 * Moves each claimed row whose session must fail to `failing`, with the
 * lease of this sweep. A claim with no recorded handoff after the handoff
 * deadline fails: its broker stopped or failed after its config write, or
 * the agent did not poll its channel in time. Postgres checks that rule on
 * its own clock, and a record that came after the read keeps the session.
 * Each batch of 100 tasks has its own `DescribeTasks`: when one batch gets
 * no answer, only the rule that needs it waits for the next sweep.
 */
async function sweepClaimed(
  target: NitroTarget,
  claimed: PoolTask[],
  now: number,
  token: string,
): Promise<void> {
  for (let i = 0; i < claimed.length; i += 100) {
    const batch = claimed.slice(i, i + 100)
    const tasks = await describeTasks(target, taskArnsOf(batch)).catch(
      (error: unknown) => {
        log.error({ step: "agent-sandbox.sweep-describe-failed", error })
        return undefined
      },
    )
    for (const row of batch)
      await sweepStep("claimed", async () => {
        const task = row.taskArn ? tasks?.get(row.taskArn) : undefined
        const claimedAt = row.claimedAt?.getTime() ?? 0
        if (tasks && !isRunning(task))
          await failSession(row, "the task does not run", { token, task })
        else if (!row.handedOffAt && claimedAt < now - HANDOFF_MS)
          await failSession(row, "the handoff did not end", {
            token,
            handoffMs: HANDOFF_MS,
          })
        else if (claimedAt < now - AGENT_SESSION_MAX_MS)
          await failSession(row, "the session reached 8 hours", { token })
      })
  }
}

async function objectExists(
  target: NitroTarget,
  Key: string,
): Promise<boolean> {
  try {
    await target.s3.send(
      new HeadObjectCommand({ Bucket: target.bucket, Key }),
      callLimit(),
    )
    return true
  } catch (error) {
    if (error instanceof NotFound) return false
    throw error
  }
}

/**
 * Hands the config to a claimed task. Gives `discard` when the task must
 * not get the config (it does not run, its start marker is there, or the
 * handoff deadline passed): the config never held a credential for it.
 * Each failure after the config write attempt deletes the config and the
 * vault, fails the session, and throws `SessionFailedError`.
 */
async function handOff(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  input: { sessionId: string; configBody: string },
): Promise<"handed" | "discard"> {
  const keys = objectKeys(row.taskKey)
  // One deadline for the broker and the sweep (HANDOFF_MS).
  const until = (row.claimedAt?.getTime() ?? 0) + HANDOFF_MS
  /**
   * The answer of `lookup`, which ends at the deadline. A failed lookup
   * (a 503 of S3, a reset) runs again. Gives undefined at the deadline.
   */
  const ask = async <T>(lookup: () => Promise<T>): Promise<T | undefined> => {
    for (;;) {
      const left = until - Date.now()
      if (left <= 0) return undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), left)
      })
      try {
        return await Promise.race([lookup(), deadline])
      } catch (error) {
        log.warn({
          step: "agent-sandbox.handoff-lookup-failed",
          taskKey: row.taskKey,
          error,
        })
        await sleep(200)
      } finally {
        clearTimeout(timer)
      }
    }
  }
  /** Gives true when `done` holds before the deadline. */
  const waitFor = async (done: () => Promise<boolean>) => {
    for (;;) {
      const held = await ask(done)
      if (held === undefined || Date.now() > until) return false
      if (held) return true
      await sleep(200)
    }
  }
  // A start marker before the config: another holder of the URL put it.
  const planted = await ask(() => objectExists(target, keys.startMarker))
  if (planted) logStartMarkerTaken(row.taskKey)
  if (planted !== false) return "discard"
  // Just before the write: the task runs, and the claim is still this one.
  const { taskArn } = row
  const task = taskArn
    ? await ask(async () =>
        (await describeTasks(target, [taskArn])).get(taskArn),
      )
    : undefined
  if (!isRunning(task)) return "discard"
  if ((await claimedPoolTask(input.sessionId))?.id !== row.id) return "discard"
  if (Date.now() > until) return "discard"
  let configDeleted = false
  try {
    // A 412 means that the config is there already: from another party, or
    // from this write when its answer was lost. Either way the session
    // fails, and the config goes. The write ends at the deadline.
    await target.s3.send(
      new PutObjectCommand({
        Bucket: target.bucket,
        Key: keys.config,
        Body: input.configBody,
        ContentType: "application/json",
        IfNoneMatch: "*",
      }),
      {
        abortSignal: AbortSignal.timeout(
          Math.max(Math.min(until - Date.now(), 10_000), 0),
        ),
      },
    )
    if (!(await waitFor(() => objectExists(target, keys.startMarker))))
      throw new Error("The agent task did not take its config in time")
    await deleteConfig(target, row.taskKey)
    configDeleted = true
    // The acknowledgment of this handoff: the first poll comes through the
    // session vault, which only the holder of the config reaches. A start
    // marker with no poll after it came from another holder of its URL.
    const polled = await waitFor(async () => {
      const poll = await services.channel.firstPoll(input.sessionId)
      return poll !== undefined && poll.getTime() <= until
    })
    if (!polled) {
      logStartMarkerTaken(row.taskKey)
      throw new Error("The agent task did not poll its channel in time")
    }
    if (!(await markPoolTaskHandedOff(row.id, HANDOFF_MS)))
      throw new Error(
        "The handoff ended after its deadline, or a sweep failed it",
      )
    return "handed"
  } catch (error) {
    // The config goes also when another broker cleans up the session: a
    // write that landed after that cleanup leaves no config.
    const cleaned: CleanupStep[] = []
    try {
      if (!configDeleted) await deleteConfig(target, row.taskKey)
      cleaned.push("config")
    } catch (deleteError) {
      logCleanupFailed(row.taskKey, "config", deleteError)
    }
    await endSession(target, services, row, {
      sessionId: input.sessionId,
      cause: "the config handoff failed",
      cleaned,
    }).catch((cleanupError: unknown) =>
      logCleanupFailed(row.taskKey, "session", cleanupError),
    )
    throw new SessionFailedError(error)
  }
}

/**
 * Gives up a claim before its config write: deletes the row and stops the
 * task. When the row is not claimed any more, the session ends, and this
 * throws. `SessionFailedError` when a sweep holds the row: that sweep
 * cleans up the session. Another error when the row is gone (a sweep
 * cleaned up the session, or Postgres ran this delete again after a lost
 * answer): then the caller closes the channel and the vault, and a second
 * close of either is harmless.
 */
async function dropClaim(
  target: NitroTarget,
  row: PoolTask,
  reason: string,
  cause: unknown,
): Promise<void> {
  const deleted = await deletePoolTask(row.id, "claimed")
  if (!deleted && (await poolTaskExists(row.id)))
    throw new SessionFailedError(cause)
  await stopTask(target, row.taskArn, reason)
  if (!deleted)
    throw new Error("The claim of the session ended during its handoff", {
      cause,
    })
}

/**
 * Claims a pool task for one session and hands the config to it. A task
 * that must not get the config is stopped, and the session takes another
 * one. When a sweep took the claimed row first, the session fails.
 */
async function claimTask(
  target: NitroTarget,
  services: NitroServices,
  input: { sessionId: string; config: AgentConfig },
): Promise<void> {
  const configBody = JSON.stringify(agentConfigSchema.parse(input.config))
  // The agent refuses a larger config.
  if (Buffer.byteLength(configBody) > AGENT_CONFIG_MAX_BYTES)
    throw new Error("The config of the agent session is too large")
  const until = Date.now() + CLAIM_WAIT_MS
  let waitId: string | undefined
  try {
    for (;;) {
      if (Date.now() > until)
        throw new Error("No agent task became ready in time")
      const row = await claimPoolTask({
        sessionId: input.sessionId,
        urlsEndAfter: new Date(Date.now() + URL_MARGIN_MS),
        waitId,
      })
      if (!row) {
        waitId ??= await addPoolWait()
        await sleep(500)
        continue
      }
      // The claim deleted the wait.
      waitId = undefined
      let outcome: "handed" | "discard"
      try {
        outcome = await handOff(target, services, row, {
          sessionId: input.sessionId,
          configBody,
        })
      } catch (error) {
        if (error instanceof SessionFailedError) throw error
        // A failure before the config write: the task never got it.
        await dropClaim(target, row, "The claim of the task failed", error)
        throw error
      }
      if (outcome === "handed") return
      await dropClaim(
        target,
        row,
        "The pool task cannot serve a claim",
        new Error("The sweep failed the session during its claim"),
      )
    }
  } finally {
    if (waitId) await deletePoolWait(waitId)
  }
}

/**
 * Sandboxes on pool tasks. `create` opens the run vault of a new session
 * (named by its random session id, with no rule and with each other host
 * refused), opens its channel, and claims a task for it. The id of a
 * sandbox is its session id. `destroy` ends the session: it stops the
 * task, and deletes the config, the channel and the vault.
 */
export function nitroSandboxProvider(input: {
  target: NitroTarget
  channel: NitroChannel
  vaultAccess: AgentVaultAccess
}): SandboxProvider {
  const { target, channel } = input
  const services = { channel, vaultAccess: input.vaultAccess }
  /**
   * Ends the session. Its vault goes first, also when Postgres does not
   * answer. Only the broker that moves the row cleans up the other steps.
   */
  const destroy = async (sessionId: string) => {
    const row = await claimedPoolTask(sessionId).catch(
      async (error: unknown) => {
        // Postgres does not answer: the vault goes anyway, then the agent
        // exits, and the sweep cleans up the rest.
        await revokeVault(services, sessionId)
        throw error
      },
    )
    if (row)
      await endSession(target, services, row, {
        sessionId,
        cause: "the session ended",
        cleaned: [],
      })
  }
  /** The channel handle, whose `destroy` ends the session too. */
  const handle = (sessionId: string): SandboxHandle =>
    new Proxy(channel.handle(sessionId), {
      get: (channelHandle, property) =>
        property === "destroy"
          ? () => destroy(sessionId)
          : Reflect.get(channelHandle, property, channelHandle),
    })
  return {
    name: "nitro",
    capabilities: (): SandboxCapabilities => ({
      fs: true,
      exec: true,
      env: true,
      ports: true,
      backgroundProcesses: true,
      writableStdin: false,
      killableProcesses: true,
      snapshots: false,
      networkPolicy: false,
      // The files go with the task.
      durableFilesystem: false,
      fork: false,
    }),
    async create() {
      const sessionId = randomBytes(16).toString("hex")
      const vault = await openRunVault({
        access: input.vaultAccess,
        runKey: sessionId,
        ttlSeconds: (AGENT_SESSION_MAX_MS + VAULT_MARGIN_MS) / 1000,
        rules: [],
        unmatchedHosts: "deny",
      })
      try {
        const proxyUrl = vault.env.HTTPS_PROXY
        if (!proxyUrl) throw new Error("The run vault gives no proxy")
        const { channelUrl } = await channel.open({ vault, sessionId })
        await claimTask(target, services, {
          sessionId,
          config: {
            version: 1,
            proxyUrl,
            proxyCaPem: vault.caPem,
            channelUrl,
          },
        })
      } catch (error) {
        // The broker that failed the session cleans up its channel and vault.
        if (error instanceof SessionFailedError) throw error
        await channel.close(sessionId).catch((closeError: unknown) =>
          log.error({
            step: "agent-sandbox.channel-close-failed",
            error: closeError,
          }),
        )
        await vault.close()
        throw error
      }
      return handle(sessionId)
    },
    async resume({ id }) {
      return (await claimedPoolTask(id)) ? handle(id) : null
    },
    destroy: ({ id }) => destroy(id),
  }
}
