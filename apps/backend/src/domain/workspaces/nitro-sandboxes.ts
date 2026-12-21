/**
 * The nitro sandbox provider (ADR-082): one isolated ECS task for each agent
 * session, taken from a pool of blank, started tasks. The backend and the
 * worker are the brokers.
 *
 * - The pool loop (`poolTick`, each second) admits the `starting` tasks
 *   that run, drops the unclaimed tasks that stopped, replaces a pool task
 *   10 minutes before the end of its URLs, and starts new pool tasks.
 * - A session claims a `ready` row in one statement (`claimPoolTask`). Before
 *   the config holds a credential, the broker checks again that the task
 *   runs and that its start marker is not there; else it discards the task
 *   and takes another. It writes the config object with `If-None-Match: *`,
 *   waits for the start marker, and deletes the config. Each failure after
 *   the write fails the session. A session that finds the pool empty waits
 *   for the next admission (one start path).
 * - The lifecycle sweep (`sweepAgentTasks`, each minute) stops each agent
 *   task with no row, each `starting` row after 5 minutes, and each claimed
 *   task that stopped, that did not poll its channel within 60 s of the
 *   claim, or whose session reached 8 hours. It fails the session of each
 *   such claimed row.
 *
 * Only the broker that moves a claimed row to `failing` fails its session,
 * and the row stays until its run vault is deleted.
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
  DeleteObjectsCommand,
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
  type PoolTask,
  recordPoolTaskStart,
} from "../../models/agent-sandbox-pool.js"
import { log } from "../../observability/logger.js"
import {
  type AgentVaultAccess,
  deleteRunVault,
  type RunVault,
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
   * The time of the first channel poll of each session of the list that
   * polled, from the clock of the server that took the poll.
   */
  firstPolls(sessionIds: string[]): Promise<Map<string, Date>>
  /** Ends the channel of the session. */
  close(sessionId: string): Promise<void>
}

/**
 * A handoff that failed after the config write. Its session is failed: the
 * row, the task, the config, the channel and the vault are cleaned up.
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
export type NitroTarget = {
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
export function nitroTarget(
  env: Record<string, string | undefined> = process.env,
): NitroTarget {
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
  const ecs = new ECSClient({})
  const functionName = env.AGENT_SANDBOX_RUN_FUNCTION?.trim()
  return {
    ecs,
    s3: new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" }),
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
/** A claimed task has its first channel poll within this time. */
const FIRST_POLL_LIMIT_MS = 60_000
/** A session waits this long for a pool task. */
const CLAIM_WAIT_MS = 3 * 60_000
/**
 * A claimed task puts its start marker within this time. After it, the
 * sweep deletes the config object of the claim.
 */
const START_MARKER_WAIT_MS = 30_000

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
  if (
    /[?&]x-amz-(?:checksum-[a-z0-9]+|sdk-checksum-algorithm)=/i.test(
      startMarkerUrl,
    )
  )
    throw new Error("The S3 client signs a checksum into a presigned PUT URL")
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
    )
    .catch((error: unknown) =>
      log.error({ step: "agent-sandbox.stop-failed", taskArn, error }),
    )
}

/**
 * Deletes the config object of each task, at most 1000 keys in one request.
 * The lifecycle rule of the bucket deletes each object after one day, so a
 * failed delete only logs.
 */
async function deleteConfigs(
  target: NitroTarget,
  taskKeys: string[],
): Promise<void> {
  for (let i = 0; i < taskKeys.length; i += 1000)
    await target.s3
      .send(
        new DeleteObjectsCommand({
          Bucket: target.bucket,
          Delete: {
            Objects: taskKeys
              .slice(i, i + 1000)
              .map((key) => ({ Key: objectKeys(key).config })),
            Quiet: true,
          },
        }),
      )
      .then(({ Errors }) => {
        if (Errors?.length)
          throw new Error(`S3 did not delete ${Errors.length} config objects`)
      })
      .catch((error: unknown) =>
        log.error({ step: "agent-sandbox.config-delete-failed", error }),
      )
}

/**
 * Fails the session of a claimed or `failing` row: stops the task, deletes
 * its config object, ends the channel and deletes the run vault, so that
 * the proxy credential in the config stops working. For a claimed row, only
 * the broker that moves the row to `failing` does this. The row goes only
 * when the vault is gone; after a failed delete the next sweep tries again.
 */
async function failSession(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  cause: string,
  task?: Task,
): Promise<void> {
  if (row.state === "claimed" && !(await markPoolTaskFailing(row.id))) return
  if (
    task &&
    agentContainer(task)?.exitCode === AGENT_EXIT_CODE.startMarkerTaken
  )
    log.error({
      step: "agent.sandbox.start_marker_taken",
      taskKey: row.taskKey,
    })
  log.warn({
    step: "agent-sandbox.session-failed",
    taskKey: row.taskKey,
    cause,
  })
  if (task?.lastStatus !== "STOPPED")
    await stopTask(target, row.taskArn, `The agent session failed: ${cause}`)
  await deleteConfigs(target, [row.taskKey])
  if (row.sessionId)
    await services.channel
      .close(row.sessionId)
      .catch((error: unknown) =>
        log.error({ step: "agent-sandbox.channel-close-failed", error }),
      )
  if (row.vaultName)
    try {
      await deleteRunVault(services.vaultAccess, row.vaultName)
    } catch (error) {
      log.error({ step: "agent-sandbox.vault-delete-failed", error })
      return
    }
  await deletePoolTask(row.id, "failing")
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
  const tasks = await describeTasks(
    target,
    rows.flatMap((row) => (row.taskArn ? [row.taskArn] : [])),
  )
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
    )
    arns.push(...(response.taskArns ?? []))
    if (!response.nextToken) return arns
    if (seen.has(response.nextToken))
      throw new Error("ListTasks of the agent tasks repeated a page token")
    seen.add(response.nextToken)
    nextToken = response.nextToken
  }
}

/**
 * One pass of the lifecycle sweep (ADR-082, decision 2): no task stays
 * without an owner, and no session stays on a task that does not serve it.
 */
export async function sweepAgentTasks(
  target: NitroTarget,
  services: NitroServices,
): Promise<void> {
  const now = Date.now()
  // The tasks first: a row exists before its task starts, so each task
  // that a row owns is in the rows that come after.
  const listed = await listAgentTasks(target)
  const rows = await listPoolTasks(["starting", "ready", "claimed", "failing"])
  const ownedArns = new Set(
    rows.flatMap((row) => (row.taskArn ? [row.taskArn] : [])),
  )
  // The broker writes the ARN to the row just after the start answers, so
  // only a task older than a minute with no row has no owner.
  for (const [arn, task] of await describeTasks(
    target,
    listed.filter((arn) => !ownedArns.has(arn)),
  ))
    if (task.createdAt && task.createdAt.getTime() < now - 60_000)
      await stopTask(target, arn, "The agent task has no pool row")

  for (const row of rows)
    if (
      row.state === "starting" &&
      row.startedAt.getTime() < now - START_LIMIT_MS &&
      (await deletePoolTask(row.id, "starting"))
    )
      await stopTask(target, row.taskArn, "The pool task did not start in time")

  // A failed session whose vault delete failed: try again.
  for (const row of rows)
    if (row.state === "failing")
      await failSession(target, services, row, "the vault delete failed")

  const claimed = rows.filter((row) => row.state === "claimed")
  const tasks = await describeTasks(
    target,
    claimed.flatMap((row) => (row.taskArn ? [row.taskArn] : [])),
  )
  const firstPolls = await services.channel.firstPolls(
    claimed.flatMap((row) => (row.sessionId ? [row.sessionId] : [])),
  )
  const handedOff: string[] = []
  for (const row of claimed) {
    const task = row.taskArn ? tasks.get(row.taskArn) : undefined
    const claimedAt = row.claimedAt?.getTime() ?? 0
    const firstPoll = row.sessionId
      ? firstPolls.get(row.sessionId)?.getTime()
      : undefined
    if (!isRunning(task))
      await failSession(target, services, row, "the task does not run", task)
    else if (
      claimedAt < now - FIRST_POLL_LIMIT_MS &&
      !(firstPoll !== undefined && firstPoll <= claimedAt + FIRST_POLL_LIMIT_MS)
    )
      await failSession(target, services, row, "no channel poll within 60 s")
    else if (claimedAt < now - AGENT_SESSION_MAX_MS)
      await failSession(target, services, row, "the session reached 8 hours")
    else if (claimedAt < now - START_MARKER_WAIT_MS) handedOff.push(row.taskKey)
  }
  // A broker that stopped after its config write leaves no config. A claim
  // in its handoff keeps its config until the agent read it.
  await deleteConfigs(target, handedOff)
  await deletePoolWaitsBefore(new Date(now - CLAIM_WAIT_MS))
}

async function objectExists(
  target: NitroTarget,
  Key: string,
): Promise<boolean> {
  try {
    await target.s3.send(new HeadObjectCommand({ Bucket: target.bucket, Key }))
    return true
  } catch (error) {
    if (error instanceof NotFound) return false
    throw error
  }
}

/**
 * Hands the config to a claimed task. Gives `discard` when the task must
 * not get the config (it does not run, or its start marker is there): the
 * config never held a credential for it. Each failure after the config
 * write fails the session and throws.
 */
async function handOff(
  target: NitroTarget,
  services: NitroServices,
  row: PoolTask,
  configBody: string,
): Promise<"handed" | "discard"> {
  const keys = objectKeys(row.taskKey)
  const task = row.taskArn
    ? (await describeTasks(target, [row.taskArn])).get(row.taskArn)
    : undefined
  if (!isRunning(task)) return "discard"
  // A start marker before the config: another holder of the URL put it.
  if (await objectExists(target, keys.startMarker)) {
    log.error({
      step: "agent.sandbox.start_marker_taken",
      taskKey: row.taskKey,
    })
    return "discard"
  }
  try {
    // A 412 means that the config is there already: from another party, or
    // from this write when its answer was lost. Either way the session
    // fails, and the config goes.
    await target.s3.send(
      new PutObjectCommand({
        Bucket: target.bucket,
        Key: keys.config,
        Body: configBody,
        ContentType: "application/json",
        IfNoneMatch: "*",
      }),
    )
    for (const until = Date.now() + START_MARKER_WAIT_MS; ;) {
      if (await objectExists(target, keys.startMarker)) break
      if (Date.now() > until)
        throw new Error("The agent task did not take its config in time")
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    await target.s3.send(
      new DeleteObjectCommand({ Bucket: target.bucket, Key: keys.config }),
    )
    return "handed"
  } catch (error) {
    await failSession(target, services, row, "the config handoff failed")
    throw new SessionFailedError(error)
  }
}

/**
 * Claims a pool task for one session and hands the config to it. A task
 * that must not get the config is stopped, and the session takes another
 * one. When a sweep took the claimed row first, the session fails.
 */
async function claimTask(
  target: NitroTarget,
  services: NitroServices,
  input: { sessionId: string; vaultName: string; config: AgentConfig },
): Promise<void> {
  const configBody = JSON.stringify(agentConfigSchema.parse(input.config))
  // The agent refuses a larger config.
  if (Buffer.byteLength(configBody) > AGENT_CONFIG_MAX_BYTES)
    throw new Error("The config of the agent session is too large")
  const until = Date.now() + CLAIM_WAIT_MS
  let waitId: string | undefined
  try {
    for (;;) {
      const row = await claimPoolTask({
        sessionId: input.sessionId,
        vaultName: input.vaultName,
        urlsEndAfter: new Date(Date.now() + URL_MARGIN_MS),
        waitId,
      })
      if (!row) {
        if (Date.now() > until)
          throw new Error("No agent task became ready in time")
        waitId ??= await addPoolWait()
        await new Promise((resolve) => setTimeout(resolve, 500))
        continue
      }
      // The claim deleted the wait.
      waitId = undefined
      let outcome: "handed" | "discard"
      try {
        outcome = await handOff(target, services, row, configBody)
      } catch (error) {
        // A failure before the config write: the task never got it.
        if (await deletePoolTask(row.id, "claimed"))
          await stopTask(target, row.taskArn, "The claim of the task failed")
        throw error
      }
      if (outcome === "handed") return
      if (!(await deletePoolTask(row.id, "claimed")))
        throw new Error("The sweep failed the session during its claim")
      await stopTask(target, row.taskArn, "The pool task cannot serve a claim")
    }
  } finally {
    if (waitId) await deletePoolWait(waitId)
  }
}

const NITRO_CAPS: SandboxCapabilities = {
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
}

/**
 * Sandboxes on pool tasks. `create` claims a task for a new session and
 * gives it the proxy of `vault` and the channel. The id of a sandbox is its
 * session id. `destroy` ends the session and stops its task; the caller
 * closes its vault.
 */
export function nitroSandboxProvider(input: {
  target: NitroTarget
  channel: NitroChannel
  vaultAccess: AgentVaultAccess
  vault: Pick<RunVault, "name" | "env" | "caPem" | "addRules">
}): SandboxProvider {
  const { target, channel } = input
  const services = { channel, vaultAccess: input.vaultAccess }
  return {
    name: "nitro",
    capabilities: () => NITRO_CAPS,
    async create() {
      const sessionId = randomBytes(16).toString("hex")
      const proxyUrl = input.vault.env.HTTPS_PROXY
      if (!proxyUrl) throw new Error("The run vault gives no proxy")
      const { channelUrl } = await channel.open({
        vault: input.vault,
        sessionId,
      })
      try {
        await claimTask(target, services, {
          sessionId,
          vaultName: input.vault.name,
          config: {
            version: 1,
            proxyUrl,
            proxyCaPem: input.vault.caPem,
            channelUrl,
          },
        })
      } catch (error) {
        // A failed session closed its channel already.
        if (error instanceof SessionFailedError) throw error
        await channel.close(sessionId).catch((closeError: unknown) =>
          log.error({
            step: "agent-sandbox.channel-close-failed",
            error: closeError,
          }),
        )
        throw error
      }
      return channel.handle(sessionId)
    },
    async resume({ id }) {
      return (await claimedPoolTask(id)) ? channel.handle(id) : null
    },
    async destroy({ id }) {
      const row = await claimedPoolTask(id)
      await channel.close(id)
      if (!row || !(await deletePoolTask(row.id, "claimed"))) return
      await deleteConfigs(target, [row.taskKey])
      await stopTask(target, row.taskArn, "The agent session ended")
    },
  }
}
