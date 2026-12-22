/**
 * The nitro sandbox provider (ADR-082): one isolated ECS task for each agent
 * session, taken from a pool of blank, started tasks. The backend and the
 * worker are the brokers.
 *
 * - The pool loop (`poolTick`, each second) admits the `starting` tasks
 *   that run, drops the unclaimed tasks that stopped, replaces a pool task
 *   10 minutes before the end of its URLs, and starts new pool tasks.
 * - A session claims a `ready` row of the task definition of its broker in
 *   one statement (`claimPoolTask`). Just before the config holds a
 *   credential, the broker checks again that the start marker is not there,
 *   that the task runs, and that the claim is still its own; else it
 *   discards the task and takes another. It writes the config object with
 *   `If-None-Match: *`, waits for the start marker, deletes the config, and
 *   waits for the first channel poll of the session. All of this ends 30 s after the claim (the handoff deadline),
 *   and the broker records the handoff. Each failure after the write fails
 *   the session. A session that finds the pool empty waits for the next
 *   admission (one start path).
 * - The deploy runs at most `AGENT_TASK_LIMIT` tasks. A session takes its
 *   place under that limit before its claim, and a session with no place
 *   fails at once with `AgentTaskLimitError`.
 * - The lifecycle sweep (`sweepAgentTasks`, each minute) stops each agent
 *   task with no row, each `starting` row after 5 minutes, each `ready` task
 *   of another release after 10 minutes, and each claimed task that stopped,
 *   whose handoff has no record after its deadline, or whose session reached
 *   8 hours. It also stops a claimed task whose session no sandbox row names
 *   after 5 minutes and whose channel does not answer. It fails the session
 *   of each such claimed row.
 *
 * A `failing` row stays until its four cleanup steps (the vault, the
 * config, the channel and the task) succeeded. Each sweep runs them again
 * until then, and each step is safe to run twice. Each session has a session
 * vault and a channel vault, named by its random session id. A broker that
 * knows that its session ended deletes both at once, before any other step
 * and before Postgres.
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

import {
  addPoolWait,
  admitPoolTask,
  claimedPoolTask,
  claimPoolTask,
  deleteCleanedPoolTask,
  failingPoolTask,
  failOtherReleaseTasks,
  failReadyPoolTask,
  isClaimOpen,
  deletePoolTask,
  deletePoolWait,
  deletePoolWaitsBefore,
  deleteUnclaimedChannels,
  insertStartingPoolTasks,
  listPoolTasks,
  markPoolTaskFailing,
  markPoolTaskHandedOff,
  type PoolTask,
  recordPoolTaskStart,
  recordTaskDefinition,
} from "../../models/agent-sandbox-pool.js"
import { log } from "../../observability/logger.js"
import {
  type AgentVaultAccess,
  deleteRunVault,
  openRunVault,
  runVaultName,
} from "./agent-vault.js"
import {
  AGENT_TASK_LIMIT,
  AgentTaskLimitError,
  INGEST_AGENT_TASK_LIMIT,
} from "./chat-lifecycle.js"
import type { NitroChannel } from "./nitro-channel.js"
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

/**
 * A claim that failed after the config write, or that a sweep failed. The
 * broker that moved the row to `failing` cleans up the task, the config, the
 * channel and the vault; when no broker moved it yet, the sweep does.
 */
class SessionFailedError extends Error {
  constructor(
    /** The handoff step that failed. */
    readonly step: string,
    cause: unknown,
  ) {
    super("The config handoff of the agent session failed", { cause })
    this.name = "SessionFailedError"
  }
}

/** The collaborators that fail a session. */
type NitroServices = { channel: NitroChannel; vaultAccess: AgentVaultAccess }

/** Why a claimed task does not get the config. */
type DiscardReason =
  | "start marker"
  | "task not running"
  | "claim closed"
  /** A lookup had no answer at the deadline. */
  | "handoff deadline"

/** Where the agent tasks run. */
export type NitroTarget = {
  ecs: ECSClient
  s3: S3Client
  bucket: string
  cluster: string
  /**
   * The ARN, with its revision, of the agent task definition of this deploy.
   * The broker starts and claims only tasks of this revision: during a
   * deploy, the old and the new processes each keep their own pool, so a
   * session never gets an agent image of the other release.
   */
  taskDefinition: string
  /** The family in that ARN. */
  taskFamily: string
  capacityProvider: string
  /** The agent task subnet. */
  subnet: string
  /** The security group of the agent sessions. */
  securityGroup: string
  /** The count of `ready` and `starting` tasks with no waiting session. */
  poolSize: number
  /**
   * After a failed start (a RunTask failure), this broker starts no
   * pool task until this time, so it does not try again in a tight loop.
   */
  startsPausedUntil: number
}

/**
 * The agent tasks of this deploy, from its settings. Throws when a setting
 * is missing, so a nitro deploy without them fails closed. The pool size is
 * 1 when it is not set.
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
  const taskDefinition = setting("AGENT_SANDBOX_TASK_DEFINITION")
  const taskFamily = /:task-definition\/([^:/]+):\d+$/.exec(taskDefinition)?.[1]
  if (!taskFamily)
    throw new Error(
      "AGENT_SANDBOX_TASK_DEFINITION must be the ARN of a task definition with its revision",
    )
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
  return {
    ecs: new ECSClient({ requestHandler }),
    // No SDK retry: a retried config write whose first answer was lost can
    // write the config again after the sweep deleted it. Each caller tries
    // again by itself (the HEAD polls, the sweep).
    s3: new S3Client({
      maxAttempts: 1,
      requestChecksumCalculation: "WHEN_REQUIRED",
      requestHandler,
    }),
    cluster,
    taskDefinition,
    taskFamily,
    bucket: setting("AGENT_SANDBOX_BUCKET"),
    capacityProvider: setting("AGENT_SANDBOX_CAPACITY_PROVIDER"),
    subnet: setting("AGENT_SANDBOX_SUBNET"),
    securityGroup: setting("AGENT_SANDBOX_SECURITY_GROUP"),
    poolSize,
    startsPausedUntil: 0,
  }
}

/** The URLs of a pool task end 5 hours after their signing at most. */
const URL_LIFETIME_S = 5 * 3600
/** A pool task is replaced this long before the end of its URLs. */
const URL_MARGIN_MS = 10 * 60_000
/**
 * The sweep stops a `starting` task after this time, and a task that ECS does
 * not show counts as ended after it (`hasEnded`).
 */
const START_LIMIT_MS = 5 * 60_000
/**
 * The sweep stops a `ready` task of another task definition after this
 * time: no process of this release claims it, and it holds a place under
 * `AGENT_TASK_LIMIT`. A process of the other release that still runs starts
 * a new one.
 */
const OTHER_RELEASE_LIMIT_MS = 10 * 60_000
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
 * The sweep checks a session that no sandbox row names this long after its
 * claim. The clone of a large repository can take longer, so the session
 * ends only when the process that creates it is gone.
 */
const RECORD_MS = 5 * 60_000
/** Longer than a broker can hold a channel with no claim (`CLAIM_WAIT_MS`). */
const UNCLAIMED_CHANNEL_MS = 10 * 60_000
/**
 * Each ECS and S3 call of the broker ends after this time, its answer body
 * included, so a stalled call never holds back a sweep.
 */
const callLimit = () => ({ abortSignal: AbortSignal.timeout(10_000) })

/**
 * Starts one agent task with these URLs, and gives its ARN. `taskKey` is the
 * idempotency token of the call. The only overrides are the two URLs in the
 * env of the agent container: never a task role, an execution role or a
 * command. The task gets the security group of the agent sessions and no
 * other group, in the agent task subnet, with no public address (ADR-082,
 * decision 5).
 */
async function startTask(
  target: NitroTarget,
  urls: { configUrl: string; startMarkerUrl: string; taskKey: string },
): Promise<string> {
  const response = await target.ecs.send(
    new RunTaskCommand({
      cluster: target.cluster,
      taskDefinition: target.taskDefinition,
      count: 1,
      capacityProviderStrategy: [{ capacityProvider: target.capacityProvider }],
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: [target.subnet],
          securityGroups: [target.securityGroup],
          assignPublicIp: "DISABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: AGENT_SANDBOX_CONTAINER_NAME,
            environment: [
              { name: AGENT_CONFIG_URL_ENV, value: urls.configUrl },
              { name: AGENT_START_MARKER_URL_ENV, value: urls.startMarkerUrl },
            ],
          },
        ],
      },
      enableExecuteCommand: false,
      // On hosted, the index runs share the cluster, and ECS takes no
      // condition on the family of a task at DescribeTasks and StopTask, only
      // its tags: the role of the broker runs, reads and stops only tasks with
      // this tag (factory, `agentBrokerStatements`).
      tags: [{ key: "ctxpipe:sandbox", value: "agent" }],
      clientToken: urls.taskKey,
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

/**
 * The task of a row has ended: ECS shows it and it does not run, or ECS does
 * not show it and the row is older than `START_LIMIT_MS`. ECS can leave out a
 * task that started just before, and it shows a stopped task for about an
 * hour, so an answer without a young task says nothing about it.
 */
function hasEnded(row: PoolTask, task: Task | undefined): boolean {
  return task
    ? !isRunning(task)
    : row.startedAt.getTime() < Date.now() - START_LIMIT_MS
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

/**
 * A pool task that ended before a session used it. The stop reason and the
 * exit code come from a `DescribeTasks` answer that the caller has already.
 */
function logPoolTaskEnded(row: PoolTask, cause: string, task?: Task) {
  log.info({
    step: "agent-sandbox.pool-task-ended",
    taskKey: row.taskKey,
    state: row.state,
    cause,
    ageMs: Date.now() - row.startedAt.getTime(),
    stoppedReason: task?.stoppedReason,
    exitCode: task && agentContainer(task)?.exitCode,
  })
}

function logCleanupFailed(taskKey: string, cleanup: string, error: unknown) {
  log.error({ step: "agent-sandbox.cleanup-failed", cleanup, taskKey, error })
}

/**
 * The tasks by ARN. A task that ECS does not know is not in the map, and
 * neither is a task that the role may not read. The role reads only tasks
 * with the agent tag (factory, `agentBrokerStatements`), and a task that ECS
 * does not know can have no tag to match: IAM then refuses the whole call.
 * So a refused call of several tasks is asked again task by task.
 * `hasEnded` decides what an absent task means.
 */
async function describeTasks(
  target: NitroTarget,
  taskArns: string[],
): Promise<Map<string, Task>> {
  const tasks = new Map<string, Task>()
  const describe = async (arns: string[]) => {
    try {
      const response = await target.ecs.send(
        new DescribeTasksCommand({ cluster: target.cluster, tasks: arns }),
        callLimit(),
      )
      for (const task of response.tasks ?? [])
        if (task.taskArn) tasks.set(task.taskArn, task)
    } catch (error) {
      if ((error as { name?: string }).name !== "AccessDeniedException")
        throw error
      if (arns.length > 1) {
        for (const arn of arns) await describe([arn])
        return
      }
      log.warn({ step: "agent-sandbox.describe-denied", taskArn: arns[0] })
    }
  }
  for (let i = 0; i < taskArns.length; i += 100)
    await describe(taskArns.slice(i, i + 100))
  return tasks
}

/** Stops a task, and logs the stop. Throws when the stop fails. */
async function sendStop(
  target: NitroTarget,
  taskArn: string,
  reason: string,
): Promise<void> {
  await target.ecs.send(
    new StopTaskCommand({ cluster: target.cluster, task: taskArn, reason }),
    callLimit(),
  )
  log.info({ step: "agent-sandbox.task-stopped", taskArn, reason })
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
  await sendStop(target, taskArn, reason).catch((error: unknown) =>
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

/** A cleanup step that does not end in this time failed. */
const CLEANUP_STEP_MS = 10_000
/**
 * A config write whose result is not known can land this long after its
 * failure (its abort ends it after 10 s at most).
 */
const CONFIG_SETTLE_MS = 2 * 60_000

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
 * Moves a claimed row to `failing`, and logs the cause. Gives the `failing`
 * row to clean up, also when the row was `failing` already (a move whose
 * answer was lost and that Postgres ran again finds no claimed row). Gives
 * null when the row stays claimed (with `handoffMs`: the handoff has a
 * record, or its deadline did not pass on the database clock) or is gone.
 */
async function failSession(
  row: PoolTask,
  cause: string,
  options: {
    handoffMs?: number
    unrecorded?: boolean
    configSettlesMs?: number
  } = {},
): Promise<PoolTask | null> {
  const failing = await markPoolTaskFailing(row.id, options)
  if (!failing) return failingPoolTask(row.id)
  log.warn({
    step: "agent-sandbox.session-failed",
    taskKey: row.taskKey,
    taskArn: row.taskArn,
    cause,
  })
  return failing
}

/**
 * The run key of the channel vault of a session. Only the root session
 * agent holds the proxy credential of that vault, and the vault holds only
 * the `sandbox-channel` rule. The commands get the credential of the session
 * vault, which never holds that rule: a command process cannot poll the
 * channel, so each command of a later turn reaches the real agent.
 */
export const channelRunKey = (sessionId: string) => `${sessionId}:channel`

/**
 * Opens the two vaults of a session and its channel, and gives the config
 * for its agent. When it fails, the caller revokes the vaults.
 */
export async function openSession(
  services: NitroServices,
  sessionId: string,
): Promise<AgentConfig> {
  const open = async (runKey: string) => {
    const vault = await openRunVault({
      access: services.vaultAccess,
      runKey,
      rules: [],
      unmatchedHosts: "deny",
    })
    const proxyUrl = vault.env.HTTPS_PROXY
    if (!proxyUrl) throw new Error("The run vault gives no proxy")
    return { vault, proxyUrl }
  }
  const session = await open(sessionId)
  const channel = await open(channelRunKey(sessionId))
  const { channelUrl } = await services.channel.open({
    vault: channel.vault,
    sessionId,
  })
  return {
    version: 1,
    proxyUrl: session.proxyUrl,
    proxyCaPem: session.vault.caPem,
    channelUrl,
    channelProxyUrl: channel.proxyUrl,
  }
}

/**
 * Deletes the session vault and the channel vault of a session that ended,
 * so that their proxy credentials stop working. Gives false when a delete
 * failed or did not end in time.
 */
async function revokeVaults(
  services: NitroServices,
  sessionId: string,
): Promise<boolean> {
  try {
    await withinLimit(
      Promise.all(
        [sessionId, channelRunKey(sessionId)].map((runKey) =>
          deleteRunVault(services.vaultAccess, runVaultName(runKey)),
        ),
      ),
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
 * Cleans up the session of a `failing` row: the vault first, so that the
 * proxy credential stops working; then the config (none after a handoff
 * that ended: the broker deleted it), the channel and the task. Each step
 * is safe to run twice, has a time limit, and runs also when another step
 * fails. The row goes when each step succeeded; else the next sweep runs
 * them again.
 */
async function cleanUpSession(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
): Promise<void> {
  const { sessionId, taskArn } = row
  let cleaned = sessionId ? await revokeVaults(services, sessionId) : true
  const steps = {
    config: async () => {
      // Only a claimed task can have a config.
      if (sessionId && !row.handedOffAt) await deleteConfig(target, row.taskKey)
    },
    channel: async () => {
      if (sessionId) await services.channel.close(sessionId)
    },
    task: async () => {
      if (!taskArn) return
      // A task that ECS no longer knows, or that stopped, needs no stop.
      const task = (await describeTasks(target, [taskArn])).get(taskArn)
      if (task?.lastStatus === "STOPPED") return
      // IAM can refuse the read of a task that ECS no longer knows. Only a
      // task that ECS does not list has ended for certain.
      if (
        !task &&
        hasEnded(row, task) &&
        !(await listAgentTasks(target)).includes(taskArn)
      )
        return
      await sendStop(
        target,
        taskArn,
        sessionId
          ? "The agent session ended"
          : "The pool task ended before a claim",
      )
    },
  }
  for (const step of ["config", "channel", "task"] as const)
    try {
      await withinLimit(steps[step](), CLEANUP_STEP_MS)
    } catch (error) {
      cleaned = false
      logCleanupFailed(row.taskKey, step, error)
    }
  // A row whose config may still land stays until its config settles.
  if (cleaned) await deleteCleanedPoolTask(row.id)
}

/**
 * Ends a session that this broker knows to have ended (a failed handoff,
 * `destroy`). Its vault goes first, before any other step and before
 * Postgres, so that a stalled step keeps no credential working. Then the
 * row moves to `failing`, and the broker cleans up the rest. When the move
 * fails, the sweep does the rest.
 */
async function endSession(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  input: {
    sessionId: string
    cause: string
    /** A config write whose result is not known can still land. */
    configUnsettled?: boolean
  },
): Promise<void> {
  await revokeVaults(services, input.sessionId)
  try {
    await withinLimit(deleteConfig(target, row.taskKey), CLEANUP_STEP_MS)
  } catch (error) {
    logCleanupFailed(row.taskKey, "config", error)
  }
  const failing = await failSession(row, input.cause, {
    configSettlesMs: input.configUnsettled ? CONFIG_SETTLE_MS : undefined,
  })
  if (failing) await cleanUpSession(target, services, failing)
}

/**
 * Starts one task for each new `starting` row. A row whose start fails is
 * deleted, and the starts of this broker pause for 30 seconds.
 */
async function refill(target: NitroTarget): Promise<void> {
  if (Date.now() < target.startsPausedUntil) return
  const rows = await insertStartingPoolTasks({
    taskDefinition: target.taskDefinition,
    poolSize: target.poolSize,
    limit: AGENT_TASK_LIMIT,
    waitsSince: new Date(Date.now() - CLAIM_WAIT_MS),
  })
  await Promise.all(
    rows.map(async (row) => {
      try {
        const urls = await signTaskUrls(target, row.taskKey)
        const taskArn = await startTask(target, {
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
        target.startsPausedUntil = Date.now() + 30_000
        await deletePoolTask(row.id, "starting")
      }
    }),
  )
}

/**
 * Records the task definition that ECS shows for each row that has none. A
 * broker of the version that recorded none starts the latest revision of
 * the family, also for the waits of this release: such a task is then in
 * the pool of its release. This goes after the first deploy with task
 * definitions (CTX-2094).
 */
async function recordTaskDefinitions(
  rows: PoolTask[],
  tasks: Map<string, Task>,
): Promise<void> {
  for (const row of rows) {
    const shown = row.taskArn && tasks.get(row.taskArn)?.taskDefinitionArn
    if (row.taskDefinition === null && shown)
      await recordTaskDefinition(row.id, shown)
  }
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
  await recordTaskDefinitions(rows, tasks)
  const dueAt = Date.now() + URL_MARGIN_MS
  for (const row of rows) {
    if (!row.taskArn) continue
    const task = tasks.get(row.taskArn)
    if (row.state === "starting") {
      // ECS can answer MISSING just after the start: the sweep stops a
      // `starting` row after its time limit.
      if (task?.lastStatus === "STOPPED") {
        if (await deletePoolTask(row.id, "starting"))
          logPoolTaskEnded(row, "the task stopped while it started", task)
      } else if (isRunning(task) && (await admitPoolTask(row.id)))
        log.info({
          step: "agent-sandbox.pool-task-ready",
          taskKey: row.taskKey,
          startMs: Date.now() - row.startedAt.getTime(),
        })
    } else if (hasEnded(row, task)) {
      // A stop of a pool task deletes its row.
      if (await deletePoolTask(row.id, "ready")) {
        logPoolTaskEnded(row, "the task does not run", task)
        await stopTask(target, row.taskArn, "The pool task does not run")
      }
    } else if (row.urlExpiresAt && row.urlExpiresAt.getTime() <= dueAt) {
      // The task keeps its place until ECS accepts its stop. When the stop
      // fails, the sweep tries again.
      if (await failReadyPoolTask(row.id))
        try {
          await sendStop(
            target,
            row.taskArn,
            "The URLs of the pool task end soon",
          )
          await deleteCleanedPoolTask(row.id)
        } catch (error) {
          logCleanupFailed(row.taskKey, "task", error)
        }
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
 *
 * 1. Clean up each `failing` row, and move each claimed row whose session
 *    must fail to `failing` and clean it up at once. All rows go at the
 *    same time, so that no stalled step or statement of one session holds
 *    back the vault delete of another. This also covers a broker that
 *    stopped after its move.
 * 2. Stop the old `ready` tasks of another release, the `starting` tasks
 *    after their time limit, and the tasks with no row.
 * 3. Delete the old waits, and the old channel rows whose session has no
 *    task.
 *
 * Each step, each row and each batch of `DescribeTasks` runs also when
 * another one fails.
 */
export async function sweepAgentTasks(
  target: NitroTarget,
  services: NitroServices,
): Promise<void> {
  const now = Date.now()

  // The rows that failed before, and the claims, at the same time.
  await Promise.all([
    sweepStep("cleanup", async () => {
      await Promise.all(
        (await listPoolTasks(["failing"])).map((row) =>
          sweepStep("cleanup", () => cleanUpSession(target, services, row)),
        ),
      )
    }),
    sweepStep("claimed", async () =>
      sweepClaimed(target, services, await listPoolTasks(["claimed"]), now),
    ),
  ])

  await sweepStep("other-release", async () => {
    // The pool loop can have failed until now. A task that ECS does not show
    // has no known release, so it stays.
    const unnamed = (await listPoolTasks(["ready"])).filter(
      (row) => row.taskDefinition === null,
    )
    await recordTaskDefinitions(
      unnamed,
      await describeTasks(target, taskArnsOf(unnamed)),
    )
    const old = await failOtherReleaseTasks({
      taskDefinition: target.taskDefinition,
      startedBefore: new Date(now - OTHER_RELEASE_LIMIT_MS),
    })
    await Promise.all(
      old.map((row) => {
        logPoolTaskEnded(row, "the task is of another release")
        return cleanUpSession(target, services, row)
      }),
    )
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
        if (await deletePoolTask(row.id, "starting")) {
          logPoolTaskEnded(row, "the task did not start in time")
          await stopTask(
            target,
            row.taskArn,
            "The pool task did not start in time",
          )
        }
      })

  const ownedArns = new Set(taskArnsOf(rows))
  const orphans = (listed ?? []).filter((arn) => !ownedArns.has(arn))
  for (let i = 0; i < orphans.length; i += 100)
    await sweepStep("orphans", async () => {
      // The broker writes the ARN to the row just after the start answers,
      // so only a task older than a minute with no row has no owner.
      for (const [arn, task] of await describeTasks(
        target,
        orphans.slice(i, i + 100),
      ))
        if (task.createdAt && task.createdAt.getTime() < now - 60_000)
          await stopTask(target, arn, "The agent task has no pool row")
    })

  await sweepStep("waits", () =>
    deletePoolWaitsBefore(new Date(now - CLAIM_WAIT_MS)),
  )
  await sweepStep("channels", () =>
    deleteUnclaimedChannels(new Date(now - UNCLAIMED_CHANNEL_MS)),
  )
}

/**
 * Fails and cleans up each claimed row whose session must fail. A claim
 * with no handoff record after the handoff deadline fails: its broker
 * stopped or failed after its config write, or the agent did not poll its
 * channel in time. Postgres decides that rule on its own clock, and a
 * record that came after the read keeps the session. A session that no
 * sandbox row names after `RECORD_MS` fails when its channel does not
 * answer: its broker stopped while it created the sandbox, so no turn and no
 * other sweep finds the session. Each batch of 100
 * tasks has its own `DescribeTasks`: when one batch gets no answer, only
 * the rule that needs it waits for the next sweep. All rows go at the same
 * time.
 */
async function sweepClaimed(
  target: NitroTarget,
  services: NitroServices,
  claimed: PoolTask[],
  now: number,
): Promise<void> {
  const batches = Array.from(
    { length: Math.ceil(claimed.length / 100) },
    (_, i) => claimed.slice(i * 100, i * 100 + 100),
  )
  await Promise.all(
    batches.map(async (batch) => {
      const tasks = await describeTasks(target, taskArnsOf(batch)).catch(
        (error: unknown) => {
          log.error({ step: "agent-sandbox.sweep-describe-failed", error })
          return undefined
        },
      )
      await Promise.all(
        batch.map((row) =>
          sweepStep("claimed", async () => {
            const task = row.taskArn ? tasks?.get(row.taskArn) : undefined
            const claimedAt = row.claimedAt?.getTime() ?? 0
            // The alarm before the move: a lost answer of the move must not
            // hide it.
            if (
              task &&
              agentContainer(task)?.exitCode ===
                AGENT_EXIT_CODE.startMarkerTaken
            )
              logStartMarkerTaken(row.taskKey)
            // The broker of a row with no handoff record can still have a
            // config write in flight, so that row waits for its config.
            const settle = row.handedOffAt
              ? {}
              : { configSettlesMs: CONFIG_SETTLE_MS }
            const failing =
              tasks && hasEnded(row, task)
                ? await failSession(row, "the task does not run", settle)
                : !row.handedOffAt
                  ? await failSession(row, "the handoff did not end", {
                      ...settle,
                      handoffMs: HANDOFF_MS,
                    })
                  : claimedAt < now - AGENT_SESSION_MAX_MS
                    ? await failSession(row, "the session reached 8 hours")
                    : !row.recordedAt &&
                        claimedAt < now - RECORD_MS &&
                        !(await answers(
                          services.channel.handle(row.sessionId ?? ""),
                        ))
                      ? await failSession(row, "no sandbox row names it", {
                          unrecorded: true,
                        })
                      : null
            if (failing) await cleanUpSession(target, services, failing)
          }),
        ),
      )
    }),
  )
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
 * Hands the config to a claimed task. Gives the reason when the task must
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
): Promise<"handed" | DiscardReason> {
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
  if (planted === undefined) return "handoff deadline"
  if (planted) return "start marker"
  // Just before the write: the task runs, and the claim is still this one.
  const { taskArn } = row
  let task: Task | undefined
  // Only a task that ECS shows gets the config: while a young task is absent,
  // the broker asks again.
  const known = await waitFor(async () => {
    const tasks = await describeTasks(target, taskArn ? [taskArn] : [])
    task = tasks.get(taskArn ?? "")
    return task !== undefined || hasEnded(row, task)
  })
  if (!known) return "handoff deadline"
  if (!isRunning(task)) {
    logPoolTaskEnded(row, "the task does not run at its claim", task)
    return "task not running"
  }
  const open = await ask(() => isClaimOpen(row.id, HANDOFF_MS))
  if (open === undefined) return "handoff deadline"
  if (!open) return "claim closed"
  /** The write failed, but S3 may still store it: no answer, or a 5xx. */
  let configUnsettled = false
  /** The step that runs, for the claim event: never the text of an error. */
  let step = "config write"
  try {
    // A 412 means that the config is there already: from another party, or
    // from this write when its answer was lost. Either way the session
    // fails, and the config goes. The write ends at the deadline.
    await target.s3
      .send(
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
      .catch((error: unknown) => {
        const status = (error as { $metadata?: { httpStatusCode?: number } })
          .$metadata?.httpStatusCode
        configUnsettled = status === undefined || status >= 500
        throw error
      })
    step = "start marker"
    if (!(await waitFor(() => objectExists(target, keys.startMarker))))
      throw new Error("The agent task did not take its config in time")
    // The config delete and the wait for the first poll run at the same
    // time, and both end at the deadline. The acknowledgment of this
    // handoff is the first poll: it comes through the channel vault, which
    // only the holder of the config reaches, so a start marker with no poll
    // after it came from another holder of its URL. A delete that did not
    // end goes to the failure path, which deletes the vault first and tries
    // the delete again.
    step = "first poll"
    const [deleted, polled] = await Promise.all([
      ask(async () => {
        await deleteConfig(target, row.taskKey)
        return true
      }),
      waitFor(async () => {
        const poll = await services.channel.firstPoll(input.sessionId)
        return poll !== undefined && poll.getTime() <= until
      }),
    ])
    if (!polled) {
      logStartMarkerTaken(row.taskKey)
      throw new Error("The agent task did not poll its channel in time")
    }
    step = "config delete"
    if (!deleted)
      throw new Error("The config of the agent task was not deleted in time")
    step = "handoff record"
    if (!(await markPoolTaskHandedOff(row.id, HANDOFF_MS)))
      throw new Error(
        "The handoff ended after its deadline, or a sweep failed it",
      )
    return "handed"
  } catch (error) {
    // The vault goes first, then the config: also when another broker
    // cleans up the session, a write that landed after that cleanup leaves
    // no config.
    await endSession(target, services, row, {
      sessionId: input.sessionId,
      cause: "the config handoff failed",
      configUnsettled,
    }).catch((cleanupError: unknown) =>
      logCleanupFailed(row.taskKey, "session", cleanupError),
    )
    throw new SessionFailedError(step, error)
  }
}

/**
 * Gives up a claim before its config write: deletes the row and stops the
 * task. When the row is not claimed any more (a sweep failed the session,
 * or Postgres ran this delete again after a lost answer), the session ends,
 * and this throws at once: the caller deletes the vault and closes the
 * channel, which is safe also when a sweep does it too, and the sweep stops
 * the task.
 */
async function dropClaim(
  target: NitroTarget,
  row: PoolTask,
  reason: string,
  cause: unknown,
): Promise<void> {
  if (!(await deletePoolTask(row.id, "claimed")))
    // The caller deletes the vault first; the sweep stops the task.
    throw new Error("The claim of the session ended during its handoff", {
      cause,
    })
  await stopTask(target, row.taskArn, reason)
}

/**
 * Claims a pool task for one session and hands the config to it. A task
 * that must not get the config is stopped, and the session takes another
 * one. When a sweep took the claimed row first, the session fails.
 */
async function claimTask(
  target: NitroTarget,
  services: NitroServices,
  input: { sessionId: string; ingest: boolean; config: AgentConfig },
): Promise<void> {
  const configBody = JSON.stringify(agentConfigSchema.parse(input.config))
  // The agent refuses a larger config.
  if (Buffer.byteLength(configBody) > AGENT_CONFIG_MAX_BYTES)
    throw new Error("The config of the agent session is too large")
  const until = Date.now() + CLAIM_WAIT_MS
  let waitId: string | null = null
  const started = Date.now()
  // One event for each claim, at its end. `handoffMs` is the sum of all
  // attempts, with the cleanup of a failed one; `waitMs` is the rest.
  const claim = {
    outcome: "failed" as "handed" | "no place" | "timed out" | "failed",
    /** The step that runs; none after a handoff that ended. */
    reason: "wait for a task" as string | undefined,
    waited: false,
    waitMs: 0,
    handoffMs: 0,
    attempts: 0,
    discards: [] as DiscardReason[],
  }
  try {
    for (;;) {
      if (Date.now() > until) {
        claim.outcome = "timed out"
        throw new Error("No agent task became ready in time")
      }
      waitId ??= await addPoolWait({
        taskDefinition: target.taskDefinition,
        ingest: input.ingest,
        limit: AGENT_TASK_LIMIT,
        ingestLimit: INGEST_AGENT_TASK_LIMIT,
        waitsSince: new Date(Date.now() - CLAIM_WAIT_MS),
      })
      if (!waitId) {
        claim.outcome = "no place"
        throw new AgentTaskLimitError()
      }
      const row = await claimPoolTask({
        taskDefinition: target.taskDefinition,
        sessionId: input.sessionId,
        ingest: input.ingest,
        urlsEndAfter: new Date(Date.now() + URL_MARGIN_MS),
        waitId,
      })
      if (!row) {
        claim.waited = true
        await sleep(500)
        continue
      }
      // The claim deleted the wait.
      waitId = null
      claim.attempts += 1
      claim.reason = "before the config write"
      const handoffStarted = Date.now()
      let outcome: "handed" | DiscardReason
      try {
        outcome = await handOff(target, services, row, {
          sessionId: input.sessionId,
          configBody,
        })
      } catch (error) {
        if (error instanceof SessionFailedError) {
          claim.reason = error.step
          throw error
        }
        // A failure before the config write: the task never got it.
        await dropClaim(target, row, "The claim of the task failed", error)
        throw error
      } finally {
        claim.handoffMs += Date.now() - handoffStarted
      }
      if (outcome === "handed") {
        claim.outcome = "handed"
        claim.reason = undefined
        return
      }
      claim.discards.push(outcome)
      await dropClaim(
        target,
        row,
        "The pool task cannot serve a claim",
        new Error("The pool task cannot serve a claim"),
      )
      claim.reason = "wait for a task"
    }
  } finally {
    claim.waitMs = Date.now() - started - claim.handoffMs
    log.info({ step: "agent-sandbox.claim", ...claim })
    // Not awaited: the caller deletes the vault first. The sweep deletes a
    // wait that this delete misses.
    if (waitId)
      void deletePoolWait(waitId).catch((error: unknown) =>
        log.error({ step: "agent-sandbox.wait-delete-failed", error }),
      )
  }
}

/**
 * True when a command reaches the task through the channel of its session:
 * two tries of 15 seconds each, 5 seconds apart, so that a short fault does
 * not end a live session.
 */
async function answers(sandbox: SandboxHandle): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(5_000)
    const result = await sandbox.process
      .exec("true", { signal: AbortSignal.timeout(15_000) })
      .catch(() => undefined)
    if (result?.exitCode === 0) return true
  }
  return false
}

/**
 * Sandboxes on pool tasks. `create` opens the session vault and the channel
 * vault of a new session (each named by its random session id, and each
 * other host refused), opens its channel, and claims a task for it. The id
 * of a sandbox is its session id. `destroy` ends the session: it stops the
 * task, and deletes the config, the channel and the two vaults.
 */
export function nitroSandboxProvider(input: {
  target: NitroTarget
  channel: NitroChannel
  vaultAccess: AgentVaultAccess
  /** The sessions are ingest shards, not chats. */
  ingest: boolean
  /** The user of each command (a root command uses the channel handle). */
  user: string
}): SandboxProvider {
  const { target, channel } = input
  const services = { channel, vaultAccess: input.vaultAccess }
  /** Ends the session. Its vault goes first, before Postgres. */
  const destroy = async (sessionId: string) => {
    await revokeVaults(services, sessionId)
    const row = await claimedPoolTask(sessionId)
    const failing = row && (await failSession(row, "the session ended"))
    if (failing) await cleanUpSession(target, services, failing)
  }
  /** The channel handle, whose `destroy` ends the session too. */
  const handle = (sessionId: string): SandboxHandle =>
    new Proxy(channel.handle(sessionId, { user: input.user }), {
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
      try {
        const config = await openSession(services, sessionId)
        // The handle before the claim: a handle that fails keeps no task.
        const sandbox = handle(sessionId)
        await claimTask(target, services, {
          sessionId,
          ingest: input.ingest,
          config,
        })
        return sandbox
      } catch (error) {
        // The broker that failed the session cleans up its channel and vault.
        if (error instanceof SessionFailedError) throw error
        // The vault first: a channel close that stalls keeps no credential.
        await revokeVaults(services, sessionId)
        await withinLimit(channel.close(sessionId), CLEANUP_STEP_MS).catch(
          (closeError: unknown) =>
            log.error({
              step: "agent-sandbox.channel-close-failed",
              error: closeError,
            }),
        )
        throw error
      }
    },
    async resume({ id }) {
      if (!(await claimedPoolTask(id))) return null
      const sandbox = handle(id)
      // The channel of a session lives in the process that claimed its
      // task. When that process is gone (a deploy, a scale-in), no command
      // reaches the task: the session ends, and the next turn or step starts
      // a new task.
      if (await answers(sandbox)) return sandbox
      log.warn({ step: "agent-sandbox.session-lost", sessionId: id })
      await destroy(id)
      return null
    },
    destroy: ({ id }) => destroy(id),
  }
}
