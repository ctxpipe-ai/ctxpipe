/**
 * The nitro sandbox provider (ADR-082): one isolated ECS task for each agent
 * session, taken from a pool of blank, started tasks. The backend and the
 * worker are the brokers.
 *
 * - The pool loop (`poolTick`, each second) admits the `starting` tasks
 *   that run, drops the pool tasks that stopped, replaces a pool task 10
 *   minutes before the end of its URLs, and starts new pool tasks.
 * - A session claims a `ready` row in one statement (`claimPoolTask`),
 *   checks again that the task runs, writes the config object with
 *   `If-None-Match: *`, waits for the start marker of the task, and deletes
 *   the config. A session that finds the pool empty waits for the next
 *   admission (one start path).
 * - The lifecycle sweep (`sweepAgentTasks`, each minute) stops each agent
 *   task with no row, each `starting` row after 5 minutes, and each claimed
 *   task that stopped or that did not poll its channel within 60 s of the
 *   claim. It fails the session of each such claimed row.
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
  AGENT_CONFIG_URL_ENV,
  AGENT_EXIT_CODE,
  AGENT_SANDBOX_CONTAINER_NAME,
  AGENT_CONFIG_MAX_BYTES,
  AGENT_SESSION_MAX_MS,
  AGENT_START_MARKER_URL_ENV,
  type AgentConfig,
  agentConfigSchema,
} from "./nitro-contract.js"

type AwsCredentials = Awaited<
  ReturnType<ReturnType<typeof fromNodeProviderChain>>
>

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
  handle(sessionId: string, options?: { user?: string }): SandboxHandle
  /** The sessions of the list whose first channel poll came. */
  polled(sessionIds: string[]): Promise<Set<string>>
  /** Ends the channel of the session. */
  close(sessionId: string): Promise<void>
}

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
   * A fresh fetch of the credentials that sign the URLs of a pool task: an
   * SDK refreshes its cached credentials only 5 to 15 minutes before their
   * end (ADR-082, decision 6 (a)).
   */
  freshCredentials: () => Promise<AwsCredentials>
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
    // A new chain has no cache, so each call fetches the credentials.
    freshCredentials: () => fromNodeProviderChain()(),
    startTask: functionName
      ? lambdaStarter({ lambda: new LambdaClient({}), functionName })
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
/** The sweep stops an agent task with no pool row after this time. */
const ORPHAN_AGE_MS = 60_000
/** The sweep stops a claimed task with no channel poll after this time. */
const FIRST_POLL_LIMIT_MS = 60_000
/** A session waits this long for a pool task. */
const CLAIM_WAIT_MS = 3 * 60_000
/** A claimed task puts its start marker within this time. */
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
    const answer: unknown = JSON.parse(
      new TextDecoder().decode(response.Payload),
    )
    const taskArn = (answer as { taskArn?: unknown } | null)?.taskArn
    if (typeof taskArn !== "string" || !taskArn.startsWith("arn:"))
      throw new Error("The start function of the agent task gave no task ARN")
    return taskArn
  }
}

function taskKeys(taskKey: string) {
  return { config: `${taskKey}/config.json`, startMarker: `${taskKey}/start` }
}

/**
 * Signs the two URLs of a pool task with credentials that the broker
 * fetched just now. The URLs end 5 hours after the signing, or at the end
 * of the credentials when that is earlier.
 */
async function signTaskUrls(
  target: NitroTarget,
  taskKey: string,
): Promise<{ configUrl: string; startMarkerUrl: string; expiresAt: Date }> {
  const credentials = await target.freshCredentials()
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
  const keys = taskKeys(taskKey)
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

/** The task runs, and its agent container has no exit code. */
function isRunning(task: Task | undefined): boolean {
  return (
    task?.lastStatus === "RUNNING" &&
    agentContainer(task)?.exitCode === undefined
  )
}

function agentContainer(task: Task) {
  return task.containers?.find(
    (container) => container.name === AGENT_SANDBOX_CONTAINER_NAME,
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
 * Deletes the config object of each task. The lifecycle rule of the bucket
 * deletes each object after one day, so a failed delete only logs.
 */
async function deleteConfigs(
  target: NitroTarget,
  taskKeysToClear: string[],
): Promise<void> {
  if (taskKeysToClear.length === 0) return
  await target.s3
    .send(
      new DeleteObjectsCommand({
        Bucket: target.bucket,
        Delete: {
          Objects: taskKeysToClear.map((key) => ({
            Key: taskKeys(key).config,
          })),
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
 * Fails the session of a claimed task: deletes its row and its config
 * object, stops the task, ends the channel and deletes the run vault, so
 * that the proxy credential in the config stops working.
 */
async function failSession(
  target: NitroTarget,
  services: { channel: NitroChannel; vaultAccess: AgentVaultAccess },
  row: PoolTask,
  cause: string,
  task?: Task,
): Promise<void> {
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
  await deletePoolTask(row.id)
  await deleteConfigs(target, [row.taskKey])
  if (!task || task.lastStatus !== "STOPPED")
    await stopTask(target, row.taskArn, `The agent session failed: ${cause}`)
  if (row.sessionId)
    await services.channel
      .close(row.sessionId)
      .catch((error: unknown) =>
        log.error({ step: "agent-sandbox.channel-close-failed", error }),
      )
  // The sweep of the run vaults deletes a vault that this delete missed.
  if (row.vaultName)
    await deleteRunVault(services.vaultAccess, row.vaultName).catch(
      (error: unknown) =>
        log.error({ step: "agent-sandbox.vault-delete-failed", error }),
    )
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
 * a row that a session claimed in the meantime stays as it is.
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
    if (!task || task.lastStatus === "STOPPED") {
      // A stop of a pool task deletes its row.
      if (await deletePoolTask(row.id, row.state))
        await deleteConfigs(target, [row.taskKey])
    } else if (
      row.state === "ready" &&
      row.urlExpiresAt &&
      row.urlExpiresAt.getTime() <= dueAt
    ) {
      if (await deletePoolTask(row.id, "ready"))
        await stopTask(
          target,
          row.taskArn,
          "The URLs of the pool task end soon",
        )
    } else if (row.state === "starting" && isRunning(task)) {
      await admitPoolTask(row.id)
    }
  }
  await refill(target)
}

/** The ARNs of the running and starting tasks of the agent family. */
async function listAgentTasks(target: NitroTarget): Promise<string[]> {
  const arns: string[] = []
  let nextToken: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const response = await target.ecs.send(
      new ListTasksCommand({
        cluster: target.cluster,
        family: target.taskFamily,
        desiredStatus: "RUNNING",
        nextToken,
      }),
    )
    arns.push(...(response.taskArns ?? []))
    if (!response.nextToken || response.nextToken === nextToken) break
    nextToken = response.nextToken
  }
  return arns
}

/**
 * One pass of the lifecycle sweep (ADR-082, decision 2): no task stays
 * without an owner.
 */
export async function sweepAgentTasks(
  target: NitroTarget,
  services: { channel: NitroChannel; vaultAccess: AgentVaultAccess },
): Promise<void> {
  const now = Date.now()
  // The tasks first: a row exists before its task starts, so each task
  // that a row owns is in the rows that come after.
  const listed = await listAgentTasks(target)
  const rows = await listPoolTasks(["starting", "ready", "claimed"])
  const byArn = new Set(
    rows.flatMap((row) => (row.taskArn ? [row.taskArn] : [])),
  )
  const unknown = listed.filter((arn) => !byArn.has(arn))
  // The broker writes the ARN to the row just after the start answers, so
  // only a task older than a minute with no row has no owner.
  for (const [arn, task] of await describeTasks(target, unknown))
    if (!task.createdAt || task.createdAt.getTime() < now - ORPHAN_AGE_MS)
      await stopTask(target, arn, "The agent task has no pool row")

  for (const row of rows)
    if (
      row.state === "starting" &&
      row.startedAt.getTime() < now - START_LIMIT_MS
    )
      if (await deletePoolTask(row.id, "starting"))
        await stopTask(
          target,
          row.taskArn,
          "The pool task did not start in time",
        )

  const claimed = rows.filter((row) => row.state === "claimed")
  const tasks = await describeTasks(
    target,
    claimed.flatMap((row) => (row.taskArn ? [row.taskArn] : [])),
  )
  const late = claimed.filter(
    (row) =>
      row.claimedAt && row.claimedAt.getTime() < now - FIRST_POLL_LIMIT_MS,
  )
  const polled = await services.channel.polled(
    late.flatMap((row) => (row.sessionId ? [row.sessionId] : [])),
  )
  for (const row of claimed) {
    const task = row.taskArn ? tasks.get(row.taskArn) : undefined
    if (!isRunning(task))
      await failSession(target, services, row, "the task does not run", task)
    else if (
      late.includes(row) &&
      !(row.sessionId && polled.has(row.sessionId))
    )
      await failSession(target, services, row, "no channel poll within 60 s")
    else if (
      row.claimedAt &&
      row.claimedAt.getTime() < now - AGENT_SESSION_MAX_MS
    )
      await failSession(target, services, row, "the session reached 8 hours")
  }
  // A broker that stopped after its config write leaves no config.
  await deleteConfigs(
    target,
    claimed.map((row) => row.taskKey),
  )
  await deletePoolWaitsBefore(new Date(now - CLAIM_WAIT_MS))
}

/**
 * Claims a pool task for one session and hands the config to it. Gives the
 * claimed row when the task put its start marker. A task that does not run
 * at the check before the config write, or whose config object exists
 * already, is never used: the session takes another one.
 */
async function claimTask(
  target: NitroTarget,
  services: { channel: NitroChannel; vaultAccess: AgentVaultAccess },
  input: { sessionId: string; vaultName: string; config: AgentConfig },
): Promise<PoolTask> {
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
      })
      if (!row) {
        if (Date.now() > until)
          throw new Error("No agent task became ready in time")
        waitId ??= await addPoolWait()
        await new Promise((resolve) => setTimeout(resolve, 500))
        continue
      }
      const task = row.taskArn
        ? (await describeTasks(target, [row.taskArn])).get(row.taskArn)
        : undefined
      if (!isRunning(task)) {
        await deletePoolTask(row.id)
        await stopTask(
          target,
          row.taskArn,
          "The pool task stopped before its claim",
        )
        continue
      }
      const keys = taskKeys(row.taskKey)
      try {
        await target.s3.send(
          new PutObjectCommand({
            Bucket: target.bucket,
            Key: keys.config,
            Body: configBody,
            ContentType: "application/json",
            IfNoneMatch: "*",
          }),
        )
      } catch (error) {
        if (
          (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode !== 412
        )
          throw Object.assign(error as Error, { claimed: row })
        // Another party wrote the config of this task: never use it.
        log.error({ step: "agent-sandbox.config-taken", taskKey: row.taskKey })
        await deletePoolTask(row.id)
        await stopTask(
          target,
          row.taskArn,
          "The config of the pool task was taken",
        )
        continue
      }
      if (!(await startMarkerPut(target, keys.startMarker)))
        throw Object.assign(
          new Error("The agent task did not take its config in time"),
          { claimed: row },
        )
      await target.s3.send(
        new DeleteObjectCommand({ Bucket: target.bucket, Key: keys.config }),
      )
      return row
    }
  } catch (error) {
    const claimed = (error as { claimed?: PoolTask }).claimed
    if (claimed)
      await failSession(target, services, claimed, "the config handoff failed")
    throw error
  } finally {
    if (waitId) await deletePoolWait(waitId)
  }
}

async function startMarkerPut(
  target: NitroTarget,
  Key: string,
): Promise<boolean> {
  for (const until = Date.now() + START_MARKER_WAIT_MS; Date.now() < until;) {
    try {
      await target.s3.send(
        new HeadObjectCommand({ Bucket: target.bucket, Key }),
      )
      return true
    } catch (error) {
      if (!(error instanceof NotFound)) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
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
  /** Runs the handle's commands as this user (the default is root). */
  user?: string
}): SandboxProvider {
  const { target, channel } = input
  const services = { channel, vaultAccess: input.vaultAccess }
  const options = input.user ? { user: input.user } : undefined
  return {
    name: "nitro",
    capabilities: () => NITRO_CAPS,
    async create() {
      const sessionId = randomBytes(16).toString("hex")
      const proxyUrl = input.vault.env.HTTPS_PROXY
      if (!proxyUrl) throw new Error("The run vault gives no proxy")
      try {
        const { channelUrl } = await channel.open({
          vault: input.vault,
          sessionId,
        })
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
        await channel.close(sessionId).catch(() => undefined)
        throw error
      }
      return channel.handle(sessionId, options)
    },
    async resume({ id }) {
      return (await claimedPoolTask(id)) ? channel.handle(id, options) : null
    },
    async destroy({ id }) {
      const row = await claimedPoolTask(id)
      await channel.close(id)
      if (!row || !(await deletePoolTask(row.id))) return
      await deleteConfigs(target, [row.taskKey])
      await stopTask(target, row.taskArn, "The agent session ended")
    },
  }
}
