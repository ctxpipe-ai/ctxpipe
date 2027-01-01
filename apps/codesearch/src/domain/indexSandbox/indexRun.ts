/**
 * The broker side of an index run in a sandbox (ADR-081, decision 2): one
 * isolated ECS task for each index run of one repository at one commit.
 *
 * 1. The broker writes the checkout tarball and puts it in the run bucket.
 * 2. It writes the config object: the presigned URLs of the run's own
 *    objects, the run id and the deadline. No secret, no trace context.
 * 3. It starts the task with one presigned GET URL of the config object (5
 *    minutes), and no other override.
 * 4. When the start marker is there, it deletes the config object, so its
 *    URL is single use in effect.
 * 5. It waits until the runner exits, and not until ECS removed the task.
 *    When the task did not start because no instance could launch, the broker
 *    waits and starts the run again as a new run:
 *    a new run id, config and start marker, before the same deadline, at
 *    most three times. At the deadline it stops the task: the run is a
 *    timeout. On a taken start marker (exit code 3), the run fails and the
 *    broker raises an alarm. On exit code 4 the runner got no config. Then a
 *    start marker that is there is one that the run did not put: the run
 *    fails, and the broker raises the same alarm. It reads the output only
 *    on exit code 0: the Zoekt shards only from their own object, which the
 *    runner puts before any job with a single-use URL, and the SCIP indexes
 *    and the report with the strict readers.
 * 6. It deletes each object of the run.
 */
import { randomBytes } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Readable } from "node:stream"

import {
  DescribeTasksCommand,
  type ECSClient,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from "@aws-sdk/client-ecs"
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { SpanStatusCode, trace } from "@opentelemetry/api"

import { log } from "../../observability/logger.js"
import type { ZoektRepo } from "../zoekt/pinManager.js"
import { writeCheckoutTarball } from "./checkoutTarball.js"
import {
  INDEX_RUN_CONFIG_URL_ENV,
  INDEX_SANDBOX_CONTAINER_NAME,
  INDEX_SANDBOX_EXIT_CODE,
  type IndexRunConfig,
  type IndexRunReport,
  indexRunConfigSchema,
} from "./contract.js"
import {
  OutputRefusedError,
  readRunReport,
  readShardTarball,
  type ShardTarballFiles,
} from "./runOutputs.js"
import { emitRunReport, recordTaskStart } from "./runTelemetry.js"

/** Where the index runs go: the run bucket, and the ECS task of a run. */
export type IndexSandboxTarget = {
  s3: S3Client
  bucket: string
  ecs: ECSClient
  cluster: string
  taskDefinition: string
  /** The small image, for a checkout with no SCIP language, if there is one. */
  zoektTaskDefinition?: string
  capacityProvider: string
  subnets: string[]
  securityGroups: string[]
}

/** An index run that did not give output. */
export class IndexRunFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IndexRunFailedError"
  }
}

/** The keys of the objects of a run. The key holds no org or repository id. */
function runKeys(runId: string) {
  return {
    config: `${runId}/config.json`,
    tarball: `${runId}/checkout.tar`,
    startMarker: `${runId}/start`,
    zoekt: `${runId}/zoekt.tar`,
    shards: `${runId}/shards.tar`,
    report: `${runId}/report.json`,
  }
}

/**
 * The presigned URLs of a run, from `s3Client()` (no checksum in a PUT URL:
 * the checksum would be the one of an empty body). Each URL is for one
 * object of the run, and each URL in the config object ends at the run
 * deadline or before it: each signature has its own signing time, and its
 * lifetime counts from that time. No URL is signed when less than 1 s is
 * left. The PUTs of the start marker and of the Zoekt shards sign
 * `If-None-Match: *`, so S3 refuses each without that header, and the second
 * PUT gives 412. The GET URL of the config object ends after 5 minutes (a
 * cold start takes about 129 s), or at the deadline when that is earlier.
 */
export async function presignRunUrls(input: {
  s3: S3Client
  bucket: string
  runId: string
  deadline: Date
}): Promise<{
  config: Pick<IndexRunConfig, "tarball" | "startMarker" | "outputs">
  configGetUrl: string
}> {
  const keys = runKeys(input.runId)
  const Bucket = input.bucket
  const sign = async (
    command: GetObjectCommand | PutObjectCommand,
    options: { signableHeaders?: Set<string>; maxSeconds?: number } = {},
  ) => {
    const signingDate = new Date()
    const left = Math.floor(
      (input.deadline.getTime() - signingDate.getTime()) / 1000,
    )
    if (left < 1)
      throw new IndexRunFailedError(
        "The deadline of the index run passed: the broker signs no URL",
      )
    const url = await getSignedUrl(input.s3, command, {
      signingDate,
      expiresIn: Math.min(options.maxSeconds ?? left, left),
      signableHeaders: options.signableHeaders,
    })
    if (/[?&]x-amz-(?:checksum-[a-z0-9]+|sdk-checksum-algorithm)=/i.test(url))
      throw new Error(
        "The S3 client signs a checksum into a presigned PUT URL: use s3Client(), with requestChecksumCalculation WHEN_REQUIRED",
      )
    return url
  }
  return {
    config: {
      tarball: {
        getUrl: await sign(new GetObjectCommand({ Bucket, Key: keys.tarball })),
      },
      startMarker: {
        putUrl: await sign(
          new PutObjectCommand({
            Bucket,
            Key: keys.startMarker,
            IfNoneMatch: "*",
          }),
          { signableHeaders: new Set(["if-none-match"]) },
        ),
      },
      outputs: {
        zoekt: {
          putUrl: await sign(
            new PutObjectCommand({
              Bucket,
              Key: keys.zoekt,
              IfNoneMatch: "*",
            }),
            { signableHeaders: new Set(["if-none-match"]) },
          ),
        },
        shards: {
          putUrl: await sign(
            new PutObjectCommand({ Bucket, Key: keys.shards }),
          ),
        },
        report: {
          putUrl: await sign(
            new PutObjectCommand({ Bucket, Key: keys.report }),
          ),
        },
      },
    },
    configGetUrl: await sign(
      new GetObjectCommand({ Bucket, Key: keys.config }),
      { maxSeconds: 300 },
    ),
  }
}

/** The result of a run whose task stopped, or that the deadline stopped. */
type IndexRunResult =
  | {
      status: "done"
      runId: string
      report: IndexRunReport
      files: ShardTarballFiles
    }
  /** The run did not end before its deadline: a skip with the reason `timeout`. */
  | { status: "timeout"; runId: string }
  /**
   * No instance could launch for the task of any attempt before the deadline:
   * a skip with the reason `no_capacity`.
   */
  | { status: "no_capacity"; runId: string }

/**
 * Does one index run of `commit` of the shared clone in a sandbox task. On
 * `done`, the checked output is in `outputDir` (which must not exist): the
 * caller decides the result from these files. The report gives only the
 * outcomes and the timings of the run, from closed lists. Each other end
 * throws `IndexRunFailedError` (or the error of S3 or ECS), and leaves no
 * `outputDir`. Each object of the run is deleted at the end.
 */
type RunInput = {
  target: IndexSandboxTarget
  sharedClonePath: string
  commit: string
  /** The Zoekt id and Name that the broker expects in each shard. */
  zoekt: ZoektRepo
  outputDir: string
  /** The time of the run, from the upload of its checkout tarball. */
  runMs: number
  pollMs?: number
  /** The wait before the next attempt when no instance could launch. */
  capacityWaitMs?: number
  /**
   * Tests only: the config schema with the loopback URLs of the S3 test
   * server. A production file cannot make that schema: the contract test
   * refuses each production file that names its option.
   */
  configSchema?: typeof indexRunConfigSchema
}

export async function runIndexSandbox(
  input: RunInput,
): Promise<IndexRunResult> {
  // The deadline of the first attempt, from the upload of its checkout
  // tarball, holds for each attempt. At most three attempts, 60 s apart.
  let deadline: Date | undefined
  for (let attempt = 1; ; attempt += 1) {
    const ended = await attemptRun(input, attempt, deadline)
    deadline = ended.deadline
    const waitMs = input.capacityWaitMs ?? 60_000
    if (
      ended.result.status !== "no_capacity" ||
      attempt >= 3 ||
      Date.now() + waitMs > latestRetryStart(deadline)
    )
      return ended.result
    await new Promise((resolve) => setTimeout(resolve, waitMs))
    // A wait that woke too late gives no attempt: less than a cold start is
    // left (`latestRetryStart`).
    if (Date.now() > latestRetryStart(deadline)) return ended.result
  }
}

/**
 * The latest time at which a later attempt may start its task: before the
 * deadline, it needs a cold start, the work of the runner, and the 60 s in
 * which the runner starts no job (`runner.ts`). Production, 21 to 28 Dec 2026
 * (156 reports of codesearch.index.sandbox.report): a cold start took up to
 * 285 s (216 s at p95), and the runner up to 45 s (`totalMs`). 285 + 45 + 60
 * is 390 s.
 */
function latestRetryStart(deadline: Date | undefined): number {
  return (deadline?.getTime() ?? 0) - 390_000
}

/**
 * The runs of this process that started and did not end: the run id and the
 * attempt of each.
 */
const runsInFlight = new Map<string, number>()

/**
 * Logs each run in flight, when codesearch stops (SIGTERM). The broker does
 * not stop their tasks: the runner ends its jobs before the deadline, and
 * the URLs of the run end at the deadline.
 */
export function logRunsCutOff(): void {
  for (const [runId, attempt] of runsInFlight)
    log.warn({ step: "codesearch.index.sandbox.cut_off", runId, attempt })
}

/**
 * One attempt: a new run, with its own run id, objects and span. It gives
 * the deadline of the run, which the next attempt keeps.
 */
function attemptRun(
  input: RunInput,
  attempt: number,
  deadline: Date | undefined,
): Promise<{ result: IndexRunResult; deadline: Date | undefined }> {
  const runId = randomBytes(16).toString("hex")
  // The span of the run. The sandbox exports no telemetry: the spans of its
  // steps come from the run report, under this span (`emitRunReport`).
  return trace.getTracer("codesearch").startActiveSpan(
    "index.sandbox.run",
    {
      attributes: {
        "index.sandbox.run_id": runId,
        "index.sandbox.attempt": attempt,
      },
    },
    async (span) => {
      const ended = { deadline }
      try {
        const result = await run(input, runId, attempt, ended)
        span.setAttribute("index.sandbox.outcome", result.status)
        return { result, deadline: ended.deadline }
      } catch (error) {
        span.setAttribute("index.sandbox.outcome", "failed")
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        })
        throw error
      } finally {
        span.end()
      }
    },
  )
}

async function run(
  input: RunInput,
  runId: string,
  attempt: number,
  firstDeadline: { deadline: Date | undefined },
): Promise<IndexRunResult> {
  const { target } = input
  const { s3, bucket: Bucket } = target
  const keys = runKeys(runId)
  const pollMs = input.pollMs ?? 2000
  let taskArn: string | undefined
  let stopped = false
  // From its first step: ECS can have the task before startTask returns.
  runsInFlight.set(runId, attempt)
  try {
    await putCheckoutTarball(input, keys.tarball)
    firstDeadline.deadline ??= new Date(Date.now() + input.runMs)
    const deadline = firstDeadline.deadline
    // A later attempt whose wait or upload left less than a cold start signs
    // no URL and starts no task (`latestRetryStart`).
    const late = () =>
      Date.now() >= deadline.getTime() ||
      (attempt > 1 && Date.now() > latestRetryStart(deadline))
    if (late()) return { status: "no_capacity", runId }
    const urls = await presignRunUrls({ s3, bucket: Bucket, runId, deadline })
    const config = (input.configSchema ?? indexRunConfigSchema).parse({
      version: 1,
      runId,
      deadline: deadline.toISOString(),
      zoekt: { repoId: input.zoekt.zoektRepoId, name: input.zoekt.zoektName },
      ...urls.config,
    } satisfies IndexRunConfig)
    await s3.send(
      new PutObjectCommand({
        Bucket,
        Key: keys.config,
        Body: JSON.stringify(config),
        ContentType: "application/json",
      }),
    )
    // The signatures and the config PUT take time too.
    if (late()) return { status: "no_capacity", runId }
    taskArn = await startTask(target, runId, urls.configGetUrl)
    log.info({ step: "codesearch.index.sandbox.started", runId, attempt })

    let configDeleted = false
    let task: Task | undefined
    for (;;) {
      if (
        !configDeleted &&
        (await objectExists(s3, Bucket, keys.startMarker))
      ) {
        await s3.send(new DeleteObjectCommand({ Bucket, Key: keys.config }))
        configDeleted = true
      }
      task = await describeTask(target, taskArn)
      stopped =
        task !== undefined &&
        (task.lastStatus === "STOPPED" || runnerExited(task))
      if (task && stopped) break
      if (Date.now() >= deadline.getTime()) {
        // A runner that started keeps the start of its task on the span.
        if (task) recordTaskStart(task)
        await stopTask(target, taskArn, pollMs, runId, "deadline")
        stopped = true
        log.info({ step: "codesearch.index.sandbox.timeout", runId })
        return { status: "timeout", runId }
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }

    // No instance could launch (a vCPU quota of the account, or no free
    // instance of the type): the task never ran, so it read no config. The
    // caller starts a new run. A start marker that is there is one that the
    // run did not put: another party read its config, and the run fails with
    // the alarm, with no new run.
    if (
      task.stopCode === "TaskFailedToStart" &&
      capacityStop(task) &&
      !(await objectExists(s3, Bucket, keys.startMarker))
    ) {
      // Only this reason goes on the span: another one, such as a failed
      // pull, can hold the image URI.
      trace
        .getActiveSpan()
        ?.setAttribute("index.sandbox.stop_reason", task.stoppedReason ?? "")
      log.warn({
        step: "codesearch.index.sandbox.no_capacity",
        runId,
        attempt,
        stoppedReason: task.stoppedReason,
      })
      return { status: "no_capacity", runId }
    }

    // Another reason of a task that did not start, before the alarm and the
    // timeout below end the run.
    if (task.stopCode === "TaskFailedToStart" && !capacityStop(task))
      log.warn({
        step: "codesearch.index.sandbox.start_failed",
        runId,
        attempt,
        stopCode: task.stopCode,
        stoppedReason: redactedStopReason(task.stoppedReason),
      })
    const taskStart = recordTaskStart(task)
    const exitCode = runnerContainer(task)?.exitCode
    // On exit code 4 the runner got no config, and a task that did not start
    // never ran: neither put the start marker. The alarm comes before the
    // timeout check below.
    if (
      exitCode === INDEX_SANDBOX_EXIT_CODE.startMarkerTaken ||
      ((exitCode === INDEX_SANDBOX_EXIT_CODE.configMissing ||
        task.stopCode === "TaskFailedToStart") &&
        (await objectExists(s3, Bucket, keys.startMarker)))
    ) {
      log.error({
        step: "codesearch.index.sandbox.start_marker_taken",
        runId,
        exitCode,
      })
      throw new IndexRunFailedError(
        "The start marker of the index run was already there: another party read its config first",
      )
    }
    // A task that stopped after the deadline (between two polls) is a
    // timeout too, also when it exited with 0.
    const endedAt = task.executionStoppedAt ?? task.stoppedAt
    if (!endedAt || endedAt.getTime() > deadline.getTime()) {
      log.info({ step: "codesearch.index.sandbox.timeout", runId })
      return { status: "timeout", runId }
    }

    if (exitCode !== INDEX_SANDBOX_EXIT_CODE.ok)
      throw new IndexRunFailedError(
        exitCode === undefined
          ? // The stop code only: a reason such as a failed pull can hold the
            // image URI, and the message goes on the span.
            `The index run stopped with no exit code: ${task.stopCode ?? "no stop code"}`
          : `The index run failed with exit code ${exitCode}`,
      )

    const report = await readRunReport(
      await objectBody(s3, Bucket, keys.report),
      runId,
    )
    // The broker installs shards only from the Zoekt object: zoekt-index ran
    // before any job of the run, and the object takes one PUT (ADR-081). On
    // another outcome than `indexed`, the object is an empty tarball, and
    // the Zoekt phase fails on the report.
    const zoektIndexed = report.indexers.some(
      (entry) => entry.indexer === "zoekt" && entry.outcome === "indexed",
    )
    await mkdir(input.outputDir, { mode: 0o700 })
    let files: ShardTarballFiles
    try {
      const zoektFiles = zoektIndexed
        ? await readShardTarball({
            kind: "zoekt",
            source: await objectBody(s3, Bucket, keys.zoekt),
            targetDir: join(input.outputDir, "zoekt"),
            zoekt: input.zoekt,
          })
        : undefined
      const scipFiles = await readShardTarball({
        kind: "scip",
        source: await objectBody(s3, Bucket, keys.shards),
        targetDir: join(input.outputDir, "scip"),
        zoekt: input.zoekt,
      })
      // The report comes after the jobs: it cannot make an empty Zoekt
      // object an index.
      if (zoektFiles?.zoektShards.length === 0)
        throw new OutputRefusedError("zoekt_shard")
      files = {
        zoektShards: zoektFiles?.zoektShards ?? [],
        scip: scipFiles.scip,
      }
    } catch (error) {
      await rm(input.outputDir, { recursive: true, force: true })
      throw error
    }
    emitRunReport(report, endedAt.getTime(), taskStart, attempt)
    return { status: "done", runId, report, files }
  } finally {
    runsInFlight.delete(runId)
    // An error of the broker while the task runs: the task must not run on.
    if (taskArn && !stopped)
      await stopTask(target, taskArn, pollMs, runId, "broker_error").catch(
        (error: unknown) =>
          log.error({
            step: "codesearch.index.sandbox.stop_failed",
            runId,
            error,
          }),
      )
    // The lifecycle rule of the bucket deletes each object after one day,
    // so a failed delete only logs. DeleteObjects can answer 200 with an
    // error for each object that it did not delete.
    await s3
      .send(
        new DeleteObjectsCommand({
          Bucket,
          Delete: {
            Objects: Object.values(keys).map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
      )
      .then(({ Errors }) => {
        if (Errors?.length)
          throw new Error(
            `S3 did not delete ${Errors.length} objects: ${Errors.map((error) => error.Code ?? "no code").join(", ")}`,
          )
      })
      .catch((error: unknown) =>
        log.error({
          step: "codesearch.index.sandbox.delete_failed",
          runId,
          error,
        }),
      )
  }
}

function runnerContainer(task: Task) {
  return task.containers?.find(
    (container) => container.name === INDEX_SANDBOX_CONTAINER_NAME,
  )
}

/**
 * The runner exited, and ECS gives all that the checks of the broker read:
 * the exit code and the time of the exit. ECS gives them while it still
 * removes the task (`DEPROVISIONING`), before `STOPPED` (ADR-081, "The end of
 * a run"). The runner is the only container of the task, so no StopTask is
 * necessary. A task with no exit code or no exit time gives its result only
 * at `STOPPED`.
 */
function runnerExited(task: Task): boolean {
  return (
    runnerContainer(task)?.exitCode !== undefined &&
    task.executionStoppedAt !== undefined
  )
}

/** No instance could launch for the task: a vCPU quota, or no free instance. */
function capacityStop(task: Task): boolean {
  return /\b(VcpuLimitExceeded|InsufficientInstanceCapacity)\b/.test(
    task.stoppedReason ?? "",
  )
}

/**
 * A stop reason for the log. A failed pull names the image of the account,
 * so each ARN, image reference (a `/` in a word, with its host and port) and
 * account id goes, and at most 300 characters stay.
 */
function redactedStopReason(reason: string | undefined): string {
  return (reason ?? "")
    .replace(/arn:aws[\w-]*:[^\s"',;()]+/g, "<arn>")
    .replace(/[\w.-]+(?::\d+)?\/[^\s"',;()]+/g, "<image>")
    .replace(/(?<!\d)\d{12}(?!\d)/g, "<account>")
    .slice(0, 300)
}

async function putCheckoutTarball(
  input: {
    target: IndexSandboxTarget
    sharedClonePath: string
    commit: string
  },
  Key: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "codesearch-run-"))
  try {
    const path = join(dir, "checkout.tar")
    const { bytes } = await writeCheckoutTarball({
      sharedClonePath: input.sharedClonePath,
      commit: input.commit,
      outputPath: path,
    })
    await input.target.s3.send(
      new PutObjectCommand({
        Bucket: input.target.bucket,
        Key,
        Body: createReadStream(path),
        ContentLength: bytes,
      }),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Starts the task of a run. The only override is the config URL in the env
 * of the runner container: never a task role, an execution role or a
 * command (ADR-081, decision 3).
 */
async function startTask(
  target: IndexSandboxTarget,
  runId: string,
  configGetUrl: string,
): Promise<string> {
  const response = await target.ecs.send(
    new RunTaskCommand({
      cluster: target.cluster,
      taskDefinition: target.taskDefinition,
      count: 1,
      capacityProviderStrategy: [{ capacityProvider: target.capacityProvider }],
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: target.subnets,
          securityGroups: target.securityGroups,
          assignPublicIp: "DISABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: INDEX_SANDBOX_CONTAINER_NAME,
            environment: [
              { name: INDEX_RUN_CONFIG_URL_ENV, value: configGetUrl },
            ],
          },
        ],
      },
      enableExecuteCommand: false,
      clientToken: runId,
    }),
  )
  const taskArn = response.tasks?.[0]?.taskArn
  if (!taskArn)
    throw new IndexRunFailedError(
      `ECS started no index task: ${(response.failures ?? [])
        .map((failure) => failure.reason ?? "no reason")
        .join(", ")}`,
    )
  return taskArn
}

async function describeTask(
  target: IndexSandboxTarget,
  taskArn: string,
): Promise<Task | undefined> {
  const response = await target.ecs.send(
    new DescribeTasksCommand({ cluster: target.cluster, tasks: [taskArn] }),
  )
  return response.tasks?.[0]
}

/**
 * Stops the task, and waits up to 2 minutes until ECS reports it stopped.
 * When ECS does not, the broker logs it: the task can still run.
 */
async function stopTask(
  target: IndexSandboxTarget,
  taskArn: string,
  pollMs: number,
  runId: string,
  cause: "deadline" | "broker_error",
): Promise<void> {
  await target.ecs.send(
    new StopTaskCommand({
      cluster: target.cluster,
      task: taskArn,
      reason:
        cause === "deadline"
          ? "The index run passed its deadline"
          : "The broker of the index run failed",
    }),
  )
  const until = Date.now() + 120_000
  while (Date.now() < until) {
    if ((await describeTask(target, taskArn))?.lastStatus === "STOPPED") return
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  log.error({ step: "codesearch.index.sandbox.stop_unconfirmed", runId })
}

async function objectExists(
  s3: S3Client,
  Bucket: string,
  Key: string,
): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket, Key }))
    return true
  } catch (error) {
    if (error instanceof NotFound) return false
    throw error
  }
}

async function objectBody(
  s3: S3Client,
  Bucket: string,
  Key: string,
): Promise<AsyncIterable<Uint8Array>> {
  const response = await s3.send(new GetObjectCommand({ Bucket, Key }))
  if (!response.Body) throw new IndexRunFailedError(`The run gave no ${Key}`)
  return response.Body as Readable
}
