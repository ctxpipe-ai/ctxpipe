import { execFileSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ECSClient } from "@aws-sdk/client-ecs"
import { S3Client } from "@aws-sdk/client-s3"
import { SpanStatusCode } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { initLogger } from "evlog"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { git, tar, zoektShard } from "../../test/indexSandboxFixtures.js"
import { startS3Server } from "../../test/s3Server.js"
import { s3Client } from "../store/shardStore.js"
import {
  INDEX_RUN_CONFIG_URL_ENV,
  INDEX_SANDBOX_CONTAINER_NAME,
  type IndexRunConfig,
  indexRunConfigSchema,
  indexRunConfigSchemaWith,
  shardTarballEntry,
} from "./contract.js"
import {
  IndexRunFailedError,
  logRunsCutOff,
  presignRunUrls,
  runIndexSandbox,
} from "./indexRun.js"

/*
 * The broker side of an index run (ADR-081, decision 2): the checkout
 * tarball, the config object, the run-task call, the wait, the stop at the
 * deadline, and the output. S3 is a real S3-compatible server (versitygw).
 * ECS has no local server, so msw answers its HTTP API, and a fake runner
 * does what the runner does: it uses only the presigned URLs.
 *
 * The ECS answers are recorded from real tasks in the self-host sandbox
 * account (2026-12-06, a Fargate cluster, a container named `runner`, the
 * same RunTask body as the broker), then sanitized: each id, account,
 * address and name is a placeholder (`recordings/ecs/`, the wire JSON). The
 * exit codes 3 and 4 (2026-12-11) and the stop at the deadline are recorded
 * too, and two exits with 0 on Managed Instances with ISOLATED_SANDBOX
 * (2026-12-11), for the start of a task, and a task that did not start
 * because no instance could launch (2026-12-21, production, Managed
 * Instances). The failure states that a healthy task cannot show are marked where
 * they are made.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const loopbackConfig = indexRunConfigSchemaWith({ loopbackHttpForTests: true })
const zoekt = { zoektRepoId: 7, zoektName: "ctxpipe:v1:org:org_a:repo:repo_b" }
const credentials = {
  accessKeyId: "AKIDTEST",
  secretAccessKey: "ecs-test-secret",
}
const ecsUrl = "https://ecs.us-west-2.amazonaws.com/"
const amzJson = { "content-type": "application/x-amz-json-1.1" }

type Recorded = Record<string, unknown> & {
  tasks: Array<Record<string, unknown>>
}
async function recording(name: string): Promise<Recorded> {
  const path = join(import.meta.dirname, "recordings", "ecs", `${name}.json`)
  return JSON.parse(await readFile(path, "utf8")) as Recorded
}

const spans = new InMemorySpanExporter()
const tracerProvider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spans)],
})

let s3Server: Awaited<ReturnType<typeof startS3Server>>
let root: string
let sharedClone: string
let commit: string
let shard: Buffer
const events: Array<Record<string, unknown>> = []

/** The ECS states of the task, each one a recorded DescribeTasks answer. */
type TaskState =
  | "exitLate"
  | "exit4Late"
  | "provisioning"
  | "running"
  | "exit0"
  | "exit0WarmInstance"
  | "exit0NewInstance"
  | "exitedWhileRemoved"
  | "exitedLateWhileRemoved"
  | "exit1WhileRemoved"
  | "noExitCodeWhileRemoved"
  | "noExitTimeWhileRemoved"
  | "exit3"
  | "exit1"
  | "exit4"
  | "stopped"
  | "noCapacity"
  | "failedToStart"
  | "failedToStartLate"
  | "nearMiss"
  | "longReason"
type Task = { state: TaskState }
let describeAnswers: Record<TaskState, Recorded>
let runTaskAnswer: Recorded
let stopTaskAnswer: Recorded
let task: Task
let runTaskBodies: Array<Record<string, unknown>>
let stopTaskBodies: Array<Record<string, unknown>>
/** The runner of the task: it gets the config URL. */
let runner: (configUrl: string, task: Task) => Promise<void>

const ecsServer = setupServer(
  http.post(ecsUrl, async ({ request }) => {
    const action = request.headers.get("x-amz-target")?.split(".")[1] ?? ""
    const body = (await request.json()) as Record<string, unknown>
    if (action === "RunTask") {
      runTaskBodies.push(body)
      const overrides = body["overrides"] as {
        containerOverrides: Array<{ environment: Array<{ value: string }> }>
      }
      const configUrl =
        overrides.containerOverrides[0]?.environment[0]?.value ?? ""
      void runner(configUrl, task).catch(() => {
        task.state = "exit1"
      })
      return HttpResponse.json(runTaskAnswer, { headers: amzJson })
    }
    if (action === "DescribeTasks")
      return HttpResponse.json(describeAnswers[task.state], {
        headers: amzJson,
      })
    if (action === "StopTask") {
      stopTaskBodies.push(body)
      task.state = "stopped"
      return HttpResponse.json(stopTaskAnswer, { headers: amzJson })
    }
    return HttpResponse.json(
      { message: `unexpected ${action}` },
      { status: 400 },
    )
  }),
)

const report = (runId: string) => ({
  version: 1,
  runId,
  indexers: [
    { indexer: "go", outcome: "indexed", durationMs: 10 },
    { indexer: "zoekt", outcome: "indexed", durationMs: 5 },
  ],
  totalMs: 20,
})

async function getConfig(configUrl: string): Promise<IndexRunConfig> {
  const response = await fetch(configUrl)
  if (!response.ok) throw new Error(`config GET gave ${response.status}`)
  return loopbackConfig.parse(await response.json())
}

/** Waits until the broker deleted the config object; gives the last status. */
async function configDeletedStatus(configUrl: string): Promise<number> {
  let status = 0
  for (let tries = 0; tries < 200; tries += 1) {
    status = (await fetch(configUrl)).status
    if (status === 404) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return status
}

const putMarker = (config: IndexRunConfig) =>
  fetch(config.startMarker.putUrl, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "",
  })

/** The PUT of the Zoekt object, as the runner sends it: the shard `data`. */
const putZoekt = (config: IndexRunConfig, data: Buffer) =>
  fetch(config.outputs.zoekt.putUrl, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: new Blob([
      new Uint8Array(tar([{ name: shardTarballEntry.zoekt(0), data }])),
    ]),
  }).then((response) => {
    if (!response.ok && response.status !== 412)
      throw new Error(`zoekt PUT gave ${response.status}`)
    return response.status
  })

/** The runner of the contract: marker, checkout, outputs, exit 0. */
async function honestRunner(configUrl: string, task: Task): Promise<void> {
  task.state = "running"
  const config = await getConfig(configUrl)
  const marker = await putMarker(config)
  if (marker.status === 412) {
    task.state = "exit3"
    return
  }
  if (!marker.ok) throw new Error(`marker PUT gave ${marker.status}`)
  const checkout = await fetch(config.tarball.getUrl)
  if (!checkout.ok) throw new Error(`tarball GET gave ${checkout.status}`)
  const files = execFileSync("tar", ["-t"], {
    input: Buffer.from(await checkout.arrayBuffer()),
  })
    .toString()
    .trim()
    .split("\n")
  if (!files.includes("main.go")) throw new Error("no main.go in the tarball")
  const put = async (url: string, body: BodyInit, headers = {}) => {
    const response = await fetch(url, { method: "PUT", body, headers })
    if (!response.ok) throw new Error(`PUT gave ${response.status}`)
  }
  // The shards of zoekt-index first, through their single-use URL.
  await putZoekt(config, shard)
  const shards = tar([
    { name: shardTarballEntry.scip("go"), data: Buffer.from("scip of go") },
  ])
  await put(config.outputs.shards.putUrl, new Blob([new Uint8Array(shards)]))
  await put(config.outputs.report.putUrl, JSON.stringify(report(config.runId)))
  task.state = "exit0"
}

function target() {
  return {
    s3: s3Client(),
    bucket: s3Server.bucket,
    ecs: new ECSClient({ region: "us-west-2", credentials }),
    cluster: "index-runs",
    taskDefinition: "index-run:3",
    capacityProvider: "index-runs-nitro",
    subnets: ["subnet-0aa"],
    securityGroups: ["sg-0bb"],
  }
}

let outputCount = 0
function run(overrides: { runMs?: number; capacityWaitMs?: number } = {}) {
  outputCount += 1
  return runIndexSandbox({
    target: target(),
    sharedClonePath: sharedClone,
    commit,
    zoekt,
    outputDir: join(root, `output-${outputCount}`),
    runMs: overrides.runMs ?? 30_000,
    pollMs: 20,
    capacityWaitMs: overrides.capacityWaitMs ?? 20,
    configSchema: loopbackConfig,
  })
}

beforeAll(async () => {
  tracerProvider.register()
  initLogger({
    env: { service: "codesearch-test", environment: "test" },
    pretty: false,
    silent: true,
    drain: (ctx) => {
      events.push(ctx.event as Record<string, unknown>)
    },
  })
  // The S3 test server is real: only ECS goes to msw.
  ecsServer.listen({ onUnhandledFrame: "bypass" })
  s3Server = await startS3Server()
  root = await mkdtemp(join(tmpdir(), "codesearch-index-run-"))
  const source = join(root, "source")
  await mkdir(source)
  await writeFile(join(source, "main.go"), "package main\n")
  git(source, "init", "-q", "-b", "main")
  git(source, "add", "-A")
  git(source, "commit", "-q", "-m", "first")
  commit = git(source, "rev-parse", "HEAD")
  git(
    root,
    "clone",
    "-q",
    "--bare",
    "--depth",
    "1",
    `file://${source}`,
    "shared.git",
  )
  sharedClone = join(root, "shared.git")
  shard = await zoektShard(join(root, "shard"), zoekt)
  runTaskAnswer = await recording("runtask")
  stopTaskAnswer = await recording("stoptask")
  const exit0 = await recording("describetasks-exit0")
  const exit4 = await recording("describetasks-exit4")
  const exitedWhileRemoved = await recording(
    "describetasks-exit0-deprovisioning",
  )
  const noCapacity = await recording(
    "describetasks-failed-to-start-no-capacity",
  )
  // Made by hand: the recorded task that did not start, with a reason
  // that is not about capacity. A failed pull names the image (here of a
  // made-up account) and the task definition.
  const failedToStart = JSON.parse(
    JSON.stringify(noCapacity).replace(
      /"stoppedReason":"[^"]*"/,
      `"stoppedReason":"CannotPullContainerError: pull image manifest has been retried 1 time(s): failed to resolve ref 111122223333.dkr.ecr.us-west-2.amazonaws.com/ctxpipe/codesearch@sha256:${"a".repeat(64)}: not found (arn:aws:ecs:us-west-2:111122223333:task-definition/index-run:3), mirror 10.0.0.1:5000/team/image:latest, account_111122223333"`,
    ),
  ) as Recorded
  describeAnswers = {
    provisioning: await recording("describetasks-provisioning"),
    running: await recording("describetasks-running"),
    exit0,
    exit3: await recording("describetasks-exit3"),
    // Made by hand: the recorded exit 0 with exit code 1, the failure of a
    // runner that a healthy task cannot show.
    exit1: JSON.parse(
      JSON.stringify(exit0).replace('"exitCode":0', '"exitCode":1'),
    ) as Recorded,
    exit4,
    stopped: await recording("describetasks-stopped-by-user"),
    // Made by hand: the recorded exit 0 and exit 4, with the stop times one
    // hour from now, after the deadline of each run of these tests.
    exitLate: late(exit0),
    exit4Late: late(exit4),
    // Recorded on Managed Instances with ISOLATED_SANDBOX (2026-12-11, the
    // codesearch image): a start on an instance that had the image, and a
    // start on a new instance.
    exit0WarmInstance: await recording("describetasks-exit0-warm-instance"),
    exit0NewInstance: await recording("describetasks-exit0-new-instance"),
    // Recorded on Managed Instances (2027-01-01, production): the runner
    // exited with 0, and ECS still removes the task (`DEPROVISIONING`).
    exitedWhileRemoved,
    // Made by hand from that recording: an exit after the deadline, exit
    // code 1, no exit code, and no exit time.
    exitedLateWhileRemoved: late(exitedWhileRemoved),
    exit1WhileRemoved: edited(
      exitedWhileRemoved,
      /"exitCode":0/,
      '"exitCode":1',
    ),
    noExitCodeWhileRemoved: edited(exitedWhileRemoved, /"exitCode":0,/, ""),
    noExitTimeWhileRemoved: edited(
      exitedWhileRemoved,
      /"executionStoppedAt":[0-9.]+,/,
      "",
    ),
    noCapacity,
    // Made by hand: a reason that holds a capacity code only inside a word.
    nearMiss: JSON.parse(
      JSON.stringify(noCapacity).replace(
        /"stoppedReason":"[^"]*"/,
        '"stoppedReason":"ResourceInitializationError: NotVcpuLimitExceededYet"',
      ),
    ) as Recorded,
    failedToStart,
    // Made by hand: the task that did not start, stopped after the deadline.
    failedToStartLate: late(failedToStart),
    // Made by hand: a reason that is longer than the log takes.
    longReason: JSON.parse(
      JSON.stringify(noCapacity).replace(
        /"stoppedReason":"[^"]*"/,
        `"stoppedReason":"ResourceInitializationError: ${"x".repeat(2_000)}"`,
      ),
    ) as Recorded,
  }
})

/** The answer with one edit of its JSON, which must change it. */
function edited(answer: Recorded, part: RegExp, value: string): Recorded {
  const before = JSON.stringify(answer)
  const after = before.replace(part, value)
  if (after === before) throw new Error(`no ${part} in the recorded answer`)
  return JSON.parse(after) as Recorded
}

function late(answer: Recorded): Recorded {
  return JSON.parse(
    JSON.stringify(answer).replace(
      /"(executionStoppedAt|stoppedAt)":[0-9.]+/g,
      `"$1":${Date.now() / 1000 + 3600}`,
    ),
  ) as Recorded
}

/** The run failed on a start marker that it did not put, and the broker raised the alarm. */
async function expectStartMarkerAlarm(error: unknown, exitCode: number) {
  expect(error).toBeInstanceOf(IndexRunFailedError)
  expect(String(error)).toMatch(/start marker/)
  expect(events).toContainEqual(
    expect.objectContaining({
      level: "error",
      step: "codesearch.index.sandbox.start_marker_taken",
      exitCode,
    }),
  )
  expect(await s3Server.keys()).toEqual([])
}

beforeEach(() => {
  s3Server.stubEnv("unused")
  task = { state: "provisioning" }
  runTaskBodies = []
  stopTaskBodies = []
  events.length = 0
  spans.reset()
  runner = honestRunner
})

afterEach(() => {
  vi.unstubAllEnvs()
  ecsServer.resetHandlers()
})

afterAll(async () => {
  await tracerProvider.shutdown()
  ecsServer.close()
  await s3Server?.stop()
  await rm(root, { recursive: true, force: true })
})

describe("runIndexSandbox", () => {
  it("runs one task, reads the checked output, and deletes the run objects", async () => {
    const result = await run()
    expect(result.status).toBe("done")
    if (result.status !== "done") return
    expect(result.report).toEqual(report(result.runId))
    expect(Object.keys(result.files.scip)).toEqual(["go"])
    expect(result.files.zoektShards).toHaveLength(1)
    expect(await s3Server.keys()).toEqual([])
  })

  it("emits the span of the run, with the spans of the report under it", async () => {
    const result = await run()
    const finished = spans.getFinishedSpans()
    const runSpan = finished.find((span) => span.name === "index.sandbox.run")
    // The start of the task, from the recorded task times (a Fargate task
    // with a pull of 0.9 s, so warm).
    expect(runSpan?.attributes).toEqual({
      "index.sandbox.run_id": result.runId,
      "index.sandbox.attempt": 1,
      "index.sandbox.outcome": "done",
      "index.sandbox.start_ms": 19_096,
      "index.sandbox.pull_ms": 877,
      "index.sandbox.start_kind": "warm",
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        step: "codesearch.index.sandbox.report",
        runId: result.runId,
        startMs: 19_096,
        pullMs: 877,
        startKind: "warm",
      }),
    )
    const steps = finished.filter(
      (span) =>
        span.parentSpanContext?.spanId === runSpan?.spanContext().spanId,
    )
    expect(steps.map((span) => [span.name, span.attributes])).toEqual([
      [
        "scip.indexer.process",
        {
          "scip.indexer": "go",
          "scip.outcome": "indexed",
          "scip.duration_ms": 10,
        },
      ],
      ["zoekt.index", { "zoekt.outcome": "indexed", "zoekt.duration_ms": 5 }],
    ])
  })

  // ECS names no new instance in DescribeTasks, so the pull time decides:
  // the image was on the instance, or the instance is new.
  it.each([
    ["exit0WarmInstance", 27_037, 170, "warm"],
    ["exit0NewInstance", 126_139, 50_076, "cold"],
  ] as const)(
    "names the start of a Managed Instances task (%s) from its pull time",
    async (state, startMs, pullMs, startKind) => {
      runner = async (configUrl, runTask) => {
        await honestRunner(configUrl, runTask)
        runTask.state = state
      }
      expect((await run()).status).toBe("done")
      const runSpan = spans
        .getFinishedSpans()
        .find((span) => span.name === "index.sandbox.run")
      expect(runSpan?.attributes).toMatchObject({
        "index.sandbox.start_ms": startMs,
        "index.sandbox.pull_ms": pullMs,
        "index.sandbox.start_kind": startKind,
      })
    },
  )

  it("gives the start also to a run that fails after its task started", async () => {
    runner = async (configUrl, runTask) => {
      await honestRunner(configUrl, runTask)
      runTask.state = "exit1"
    }
    await expect(run()).rejects.toThrow(IndexRunFailedError)
    const runSpan = spans
      .getFinishedSpans()
      .find((span) => span.name === "index.sandbox.run")
    expect(runSpan?.attributes).toMatchObject({
      "index.sandbox.outcome": "failed",
      "index.sandbox.start_kind": "warm",
    })
  })

  it("starts the task with only the config URL, and no role override", async () => {
    await run()
    expect(runTaskBodies).toHaveLength(1)
    const [body] = runTaskBodies
    expect(Object.keys(body ?? {}).sort()).toEqual([
      "capacityProviderStrategy",
      "clientToken",
      "cluster",
      "count",
      "enableExecuteCommand",
      "networkConfiguration",
      "overrides",
      "taskDefinition",
    ])
    expect(body?.["overrides"]).toEqual({
      containerOverrides: [
        {
          name: INDEX_SANDBOX_CONTAINER_NAME,
          environment: [
            { name: INDEX_RUN_CONFIG_URL_ENV, value: expect.any(String) },
          ],
        },
      ],
    })
    expect(JSON.stringify(body)).not.toMatch(
      /RoleArn|taskRole|executionRole|"command"/i,
    )
    expect(body?.["networkConfiguration"]).toEqual({
      awsvpcConfiguration: {
        subnets: ["subnet-0aa"],
        securityGroups: ["sg-0bb"],
        assignPublicIp: "DISABLED",
      },
    })
    expect(body?.["enableExecuteCommand"]).toBe(false)
  })

  it("writes a config that names only the objects of its run, with no secret and no trace context", async () => {
    let seen: { text: string; config: IndexRunConfig } | undefined
    runner = async (configUrl, task) => {
      const response = await fetch(configUrl)
      const text = await response.text()
      seen = { text, config: loopbackConfig.parse(JSON.parse(text)) }
      await honestRunner(configUrl, task)
    }
    const result = await run()
    if (!seen) throw new Error("the runner saw no config")
    const { text, config } = seen
    expect(config.runId).toBe(result.runId)
    expect(config.zoekt).toEqual({
      repoId: zoekt.zoektRepoId,
      name: zoekt.zoektName,
    })
    expect(text).not.toContain(process.env["AWS_SECRET_ACCESS_KEY"] ?? "unset")
    expect(text).not.toMatch(/traceparent|tracestate|baggage|org_a\/|github/i)
    const urls = [
      config.tarball.getUrl,
      config.startMarker.putUrl,
      config.outputs.zoekt.putUrl,
      config.outputs.shards.putUrl,
      config.outputs.report.putUrl,
    ]
    const paths = urls.map((url) => new URL(url).pathname)
    expect(new Set(paths).size).toBe(5)
    for (const path of paths)
      expect(path).toMatch(
        new RegExp(`^/${s3Server.bucket}/${result.runId}/[a-z.]+$`),
      )
    expect(paths.some((path) => path.endsWith("/config.json"))).toBe(false)
    // Each URL ends at the run deadline.
    for (const url of urls)
      expect(
        Number(new URL(url).searchParams.get("X-Amz-Expires")),
      ).toBeLessThanOrEqual(30)
  })

  it("deletes the config object after the start marker, so a replay of its URL gives 404", async () => {
    let replay: number | undefined
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      expect((await putMarker(config)).ok).toBe(true)
      replay = await configDeletedStatus(configUrl)
      task.state = "exit1"
    }
    await expect(run()).rejects.toBeInstanceOf(IndexRunFailedError)
    expect(replay).toBe(404)
  })

  it("signs If-None-Match into the start marker URL", async () => {
    let withoutHeader: number | undefined
    let second: number | undefined
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      withoutHeader = (
        await fetch(config.startMarker.putUrl, { method: "PUT", body: "" })
      ).status
      expect((await putMarker(config)).ok).toBe(true)
      second = (await putMarker(config)).status
      task.state = "exit1"
    }
    await expect(run()).rejects.toBeInstanceOf(IndexRunFailedError)
    expect(withoutHeader).toBe(403)
    expect(second).toBe(412)
  })

  it("installs the shards of the first PUT of the Zoekt object: a second PUT with the runner's URL gives 412", async () => {
    let withoutHeader: number | undefined
    let second: number | undefined
    const other = await zoektShard(join(root, "shard-later"), zoekt, {
      "later.go": "package later\n",
    })
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      withoutHeader = (
        await fetch(config.outputs.zoekt.putUrl, { method: "PUT", body: "" })
      ).status
      await honestRunner(configUrl, task)
      // A job with root in the VM holds the URL after the runner's PUT.
      second = await putZoekt(config, other)
    }
    const result = await run()
    expect(withoutHeader).toBe(403)
    expect(second).toBe(412)
    if (result.status !== "done") throw new Error("the run did not end")
    expect(result.files.zoektShards).toHaveLength(1)
    expect(await readFile(result.files.zoektShards[0] ?? "")).toEqual(shard)
  })

  it("refuses a report that names an empty Zoekt object an index", async () => {
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      await putMarker(config)
      // zoekt-index gave no shards; the report comes after the jobs.
      await fetch(config.outputs.zoekt.putUrl, {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: new Blob([new Uint8Array(tar([]))]),
      })
      await fetch(config.outputs.shards.putUrl, {
        method: "PUT",
        body: new Blob([new Uint8Array(tar([]))]),
      })
      await fetch(config.outputs.report.putUrl, {
        method: "PUT",
        body: JSON.stringify(report(config.runId)),
      })
      task.state = "exit0"
    }
    await expect(run()).rejects.toMatchObject({ code: "zoekt_shard" })
    expect(await s3Server.keys()).toEqual([])
  })

  it("on a taken start marker, fails the run, raises the alarm, and reads no output", async () => {
    runner = async (configUrl, task) => {
      // Another party read the config first: it set the marker, and it
      // wrote output for the run.
      const stolen = await getConfig(configUrl)
      expect((await putMarker(stolen)).ok).toBe(true)
      await fetch(stolen.outputs.report.putUrl, {
        method: "PUT",
        body: JSON.stringify(report(stolen.runId)),
      })
      await honestRunner(configUrl, task)
    }
    await expectStartMarkerAlarm(
      await run().catch((caught: unknown) => caught),
      3,
    )
    expect(await readdir(root)).not.toContain(`output-${outputCount}`)
    // The run span says so, and no span of the report comes from the run.
    const finished = spans.getFinishedSpans()
    expect(finished.map((span) => span.name)).toEqual(["index.sandbox.run"])
    expect(finished[0]?.attributes["index.sandbox.outcome"]).toBe("failed")
    expect(finished[0]?.status.code).toBe(SpanStatusCode.ERROR)
  })

  it("on a start marker that the run did not put, and no config for the run, fails the run and raises the alarm", async () => {
    runner = async (configUrl, task) => {
      // Another party read the config first and set the marker. The broker
      // deleted the config, so the runner did not get it.
      expect((await putMarker(await getConfig(configUrl))).ok).toBe(true)
      expect(await configDeletedStatus(configUrl)).toBe(404)
      task.state = "exit4"
    }
    await expectStartMarkerAlarm(
      await run().catch((caught: unknown) => caught),
      4,
    )
  })

  it("on exit 4, raises the alarm on a start marker that is there when the task stopped", async () => {
    let stolen: IndexRunConfig | undefined
    runner = async (configUrl, task) => {
      stolen = await getConfig(configUrl)
      task.state = "running"
    }
    // Another party puts the marker, and the task stops with exit 4.
    ecsServer.use(
      http.post(ecsUrl, async ({ request }) => {
        const action = request.headers.get("x-amz-target") ?? ""
        if (!action.endsWith(".DescribeTasks") || !stolen) return undefined
        expect((await putMarker(stolen)).ok).toBe(true)
        task.state = "exit4"
        return undefined
      }),
    )
    await expectStartMarkerAlarm(
      await run().catch((caught: unknown) => caught),
      4,
    )
  })

  it("on exit 4 after the deadline, raises the alarm on a start marker that the run did not put", async () => {
    runner = async (configUrl, task) => {
      expect((await putMarker(await getConfig(configUrl))).ok).toBe(true)
      task.state = "exit4Late"
    }
    await expectStartMarkerAlarm(
      await run().catch((caught: unknown) => caught),
      4,
    )
  })

  it("fails a run that did not get its config, with no alarm when no start marker was put", async () => {
    runner = async (_, task) => {
      task.state = "exit4"
    }
    await expect(run()).rejects.toThrow(/exit code 4/)
    expect(events.map((event) => event["step"])).not.toContain(
      "codesearch.index.sandbox.start_marker_taken",
    )
    expect(await s3Server.keys()).toEqual([])
  })

  it("fails a run with another exit code, and reads no output", async () => {
    runner = async (configUrl, task) => {
      await honestRunner(configUrl, task)
      task.state = "exit1"
    }
    await expect(run()).rejects.toThrow(/exit code 1/)
    expect(await s3Server.keys()).toEqual([])
  })

  describe("a runner that exited while ECS still removes its task", () => {
    /** An honest runner whose task then stays in `state`. */
    const exitsIn = (state: TaskState) => {
      runner = async (configUrl, runTask) => {
        await honestRunner(configUrl, runTask)
        runTask.state = state
      }
    }

    it("installs the output at once, and does not stop the task", async () => {
      // The task never gets to STOPPED: a broker that waits for it times out.
      exitsIn("exitedWhileRemoved")
      const result = await run()
      if (result.status !== "done") throw new Error(result.status)
      expect(result.files.zoektShards).toHaveLength(1)
      expect(Object.keys(result.files.scip)).toEqual(["go"])
      expect(stopTaskBodies).toEqual([])
      expect(await s3Server.keys()).toEqual([])
    })

    it("fails on another exit code, and installs nothing", async () => {
      exitsIn("exit1WhileRemoved")
      await expect(run()).rejects.toThrow(/exit code 1/)
      expect(await readdir(root)).not.toContain(`output-${outputCount}`)
      expect(await s3Server.keys()).toEqual([])
    })

    it("is a timeout when it exited after the deadline, and installs nothing", async () => {
      exitsIn("exitedLateWhileRemoved")
      expect((await run()).status).toBe("timeout")
      expect(await readdir(root)).not.toContain(`output-${outputCount}`)
      expect(await s3Server.keys()).toEqual([])
    })

    it.each(["noExitCodeWhileRemoved", "noExitTimeWhileRemoved"] as const)(
      "waits on, and installs nothing, while ECS does not give the whole exit (%s)",
      async (state) => {
        exitsIn(state)
        expect((await run({ runMs: 1_500 })).status).toBe("timeout")
        expect(stopTaskBodies).toHaveLength(1)
        expect(await readdir(root)).not.toContain(`output-${outputCount}`)
        expect(await s3Server.keys()).toEqual([])
      },
    )
  })

  it("refuses output that fails the strict reader", async () => {
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      await putMarker(config)
      await putZoekt(config, shard)
      await fetch(config.outputs.shards.putUrl, {
        method: "PUT",
        body: new Blob([
          new Uint8Array(
            tar([{ name: "scip/../../escape", data: Buffer.from("x") }]),
          ),
        ]),
      })
      await fetch(config.outputs.report.putUrl, {
        method: "PUT",
        body: JSON.stringify(report(config.runId)),
      })
      task.state = "exit0"
    }
    await expect(run()).rejects.toMatchObject({ code: "entry_name" })
    expect(await s3Server.keys()).toEqual([])
  })

  it("stops a run at its deadline, and reports it as a timeout", async () => {
    runner = async (_, task) => {
      task.state = "running"
    }
    const result = await run({ runMs: 1_500 })
    expect(result.status).toBe("timeout")
    // The runner had started: the run keeps the start of its task.
    expect(
      spans.getFinishedSpans().find((span) => span.name === "index.sandbox.run")
        ?.attributes,
    ).toMatchObject({
      "index.sandbox.outcome": "timeout",
      "index.sandbox.start_ms": 12_036,
      "index.sandbox.pull_ms": 965,
      "index.sandbox.start_kind": "warm",
    })
    expect(stopTaskBodies).toEqual([
      expect.objectContaining({
        cluster: "index-runs",
        task: runTaskAnswer.tasks[0]?.["taskArn"],
      }),
    ])
    expect(await s3Server.keys()).toEqual([])
  })

  it("reports a task that exits with 0 after the deadline as a timeout, and reads no output", async () => {
    runner = async (configUrl, task) => {
      await honestRunner(configUrl, task)
      task.state = "exitLate"
    }
    const result = await run()
    expect(result.status).toBe("timeout")
    expect(stopTaskBodies).toEqual([])
    expect(await readdir(root)).not.toContain(`output-${outputCount}`)
    expect(await s3Server.keys()).toEqual([])
  })

  it("stops the task when the broker fails while the task runs", async () => {
    runner = async (_, task) => {
      task.state = "running"
    }
    ecsServer.use(
      http.post(ecsUrl, ({ request }) => {
        const action = request.headers.get("x-amz-target") ?? ""
        if (!action.endsWith(".DescribeTasks") || stopTaskBodies.length > 0)
          return undefined
        // Made by hand: the throttling error of the ECS JSON API.
        return HttpResponse.json(
          { __type: "ThrottlingException", message: "Rate exceeded" },
          { status: 400, headers: amzJson },
        )
      }),
    )
    await expect(run()).rejects.toThrow(/Rate exceeded/)
    expect(stopTaskBodies).toHaveLength(1)
    expect(await s3Server.keys()).toEqual([])
  })

  it("fails when ECS starts no task, and deletes the run objects", async () => {
    ecsServer.use(
      http.post(ecsUrl, () =>
        // Made by hand: a RunTask that finds no capacity, in the failure
        // shape of the recorded RunTask answer.
        HttpResponse.json(
          {
            failures: [
              {
                arn: "arn:aws:ecs:us-west-2:000000000000:container-instance/index-runs/00000000000000000000000000000009",
                reason: "RESOURCE:CPU",
              },
            ],
            tasks: [],
          },
          { headers: amzJson },
        ),
      ),
    )
    await expect(run()).rejects.toThrow(/RESOURCE:CPU/)
    expect(await s3Server.keys()).toEqual([])
  })

  it("logs each run in flight when codesearch stops, and no run that ended", async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    runner = async (configUrl, runTask) => {
      runTask.state = "running"
      await held
      await honestRunner(configUrl, runTask)
    }
    const result = run()
    try {
      await vi.waitFor(() =>
        expect(events.map((event) => event["step"])).toContain(
          "codesearch.index.sandbox.started",
        ),
      )
      const runId = events.find(
        (event) => event["step"] === "codesearch.index.sandbox.started",
      )?.["runId"]
      logRunsCutOff()
      expect(events).toContainEqual(
        expect.objectContaining({
          level: "warn",
          step: "codesearch.index.sandbox.cut_off",
          runId,
          attempt: 1,
        }),
      )
    } finally {
      // The run ends also when an expect failed: no task of it is left.
      release()
    }
    expect((await result).status).toBe("done")
    events.length = 0
    logRunsCutOff()
    expect(events).toEqual([])
  })

  describe("a task that did not start because no instance could launch", () => {
    /** The runner of each attempt: the first `failures` find no instance. */
    function noCapacityFirst(failures: number) {
      const configUrls: string[] = []
      runner = async (configUrl, runTask) => {
        configUrls.push(configUrl)
        if (configUrls.length <= failures) runTask.state = "noCapacity"
        else await honestRunner(configUrl, runTask)
      }
      return configUrls
    }
    const runSpans = () =>
      spans
        .getFinishedSpans()
        .filter((span) => span.name === "index.sandbox.run")
        .map((span) => span.attributes)

    it("waits and starts a new run: a new run id, config and start marker", async () => {
      const configUrls = noCapacityFirst(1)
      const result = await run({ runMs: 10 * 60_000 })
      expect(result.status).toBe("done")
      // Two RunTask calls, each with its own run id and config URL.
      const tokens = runTaskBodies.map((body) => body["clientToken"])
      expect(tokens).toHaveLength(2)
      expect(new Set(tokens).size).toBe(2)
      expect(tokens[1]).toBe(result.runId)
      expect(new Set(configUrls).size).toBe(2)
      // The first run's config is gone: no attempt can read it.
      expect((await fetch(configUrls[0] ?? "")).status).toBe(404)
      expect(runSpans()).toEqual([
        expect.objectContaining({
          "index.sandbox.run_id": tokens[0],
          "index.sandbox.attempt": 1,
          "index.sandbox.outcome": "no_capacity",
          "index.sandbox.stop_reason":
            expect.stringMatching(/VcpuLimitExceeded/),
        }),
        expect.objectContaining({
          "index.sandbox.run_id": tokens[1],
          "index.sandbox.attempt": 2,
          "index.sandbox.outcome": "done",
        }),
      ])
      expect(events).toContainEqual(
        expect.objectContaining({
          level: "warn",
          step: "codesearch.index.sandbox.no_capacity",
          runId: tokens[0],
          attempt: 1,
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          step: "codesearch.index.sandbox.report",
          runId: result.runId,
          attempt: 2,
        }),
      )
      expect(await s3Server.keys()).toEqual([])
    })

    it("gives no_capacity after its last attempt, and deletes the objects of each run", async () => {
      noCapacityFirst(Number.POSITIVE_INFINITY)
      const result = await run({ runMs: 10 * 60_000 })
      expect(result.status).toBe("no_capacity")
      expect(runTaskBodies).toHaveLength(3)
      expect(runSpans().map((span) => span["index.sandbox.outcome"])).toEqual([
        "no_capacity",
        "no_capacity",
        "no_capacity",
      ])
      expect(await s3Server.keys()).toEqual([])
    })

    it.each([
      // The first attempt takes 61 s and the wait 20 ms: 1 ms less than
      // 390 s is left.
      [61_020 + 390_000 - 1, 1],
      // Exactly 390 s are left: one more attempt, which runs.
      [61_020 + 390_000, 2],
    ])(
      "starts a new attempt only when a cold start, the runner's work and its 60 s margin are left after the wait (run of %i ms)",
      async (runMs, attempts) => {
        // Only Date is fake: the first attempt takes 61 s.
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
          let tries = 0
          runner = async (configUrl, runTask) => {
            tries += 1
            if (tries > 1) return honestRunner(configUrl, runTask)
            vi.setSystemTime(Date.now() + 61_000)
            runTask.state = "noCapacity"
          }
          const result = await run({ runMs })
          expect(result.status).toBe(attempts === 1 ? "no_capacity" : "done")
          expect(runTaskBodies).toHaveLength(attempts)
        } finally {
          vi.useRealTimers()
        }
      },
    )

    it("starts no new attempt when the wait woke so late that less than a cold start is left", async () => {
      // Only Date is fake. The wait (its own length, 4_321 ms) wakes 100 s
      // late: 8 minutes of the run, less the wait and the delay, leave less
      // than the 390 s that a second attempt needs.
      vi.useFakeTimers({ toFake: ["Date"] })
      const realSetTimeout = globalThis.setTimeout
      const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        ms?: number,
        ...rest: unknown[]
      ) => {
        if (ms !== 4_321) return realSetTimeout(handler, ms, ...rest)
        vi.setSystemTime(Date.now() + ms + 100_000)
        return realSetTimeout(handler, 0)
      }) as typeof setTimeout)
      try {
        noCapacityFirst(Number.POSITIVE_INFINITY)
        const result = await run({ runMs: 8 * 60_000, capacityWaitMs: 4_321 })
        expect(result.status).toBe("no_capacity")
        expect(runTaskBodies).toHaveLength(1)
        // No second attempt: no span, no upload.
        expect(runSpans()).toEqual([
          expect.objectContaining({
            "index.sandbox.attempt": 1,
            "index.sandbox.outcome": "no_capacity",
          }),
        ])
        expect(await s3Server.keys()).toEqual([])
      } finally {
        timers.mockRestore()
        vi.useRealTimers()
      }
    })

    it.each(["failedToStart", "nearMiss"] as const)(
      "fails at once, with no new run and no stop reason on the span, when the task did not start for another reason (%s)",
      async (state) => {
        runner = async (_configUrl, runTask) => {
          runTask.state = state
        }
        await expect(run({ runMs: 10 * 60_000 })).rejects.toThrow(
          IndexRunFailedError,
        )
        expect(runTaskBodies).toHaveLength(1)
        expect(runSpans()).toEqual([
          expect.objectContaining({ "index.sandbox.outcome": "failed" }),
        ])
        // A failed pull's reason can hold the image URI: neither the
        // attributes nor the status of the span have it.
        expect(runSpans()[0]).not.toHaveProperty("index.sandbox.stop_reason")
        const status = spans
          .getFinishedSpans()
          .find((span) => span.name === "index.sandbox.run")?.status.message
        expect(status).toBe(
          "The index run stopped with no exit code: TaskFailedToStart",
        )
        expect(events).toContainEqual(
          expect.objectContaining({
            level: "warn",
            step: "codesearch.index.sandbox.start_failed",
            attempt: 1,
            stopCode: "TaskFailedToStart",
          }),
        )
        expect(await s3Server.keys()).toEqual([])
      },
    )

    it("logs the reason of a task that did not start with no image, no ARN and no account", async () => {
      runner = async (_configUrl, runTask) => {
        runTask.state = "failedToStart"
      }
      await expect(run({ runMs: 10 * 60_000 })).rejects.toThrow(
        IndexRunFailedError,
      )
      const warn = events.find(
        (event) => event["step"] === "codesearch.index.sandbox.start_failed",
      )
      expect(warn?.["stoppedReason"]).toBe(
        "CannotPullContainerError: pull image manifest has been retried 1 time(s): failed to resolve ref <image> not found (<arn>), mirror <image>, account_<account>",
      )
      expect(JSON.stringify(events)).not.toMatch(
        /111122223333|dkr\.ecr|sha256|arn:aws|10\.0\.0\.1|team\/image/,
      )
    })

    it("logs the reason of a task that did not start also when its start marker raises the alarm", async () => {
      runner = async (configUrl, runTask) => {
        await putMarker(await getConfig(configUrl))
        runTask.state = "failedToStart"
      }
      await expect(run({ runMs: 10 * 60_000 })).rejects.toThrow(/start marker/)
      expect(events.map((event) => event["step"])).toEqual(
        expect.arrayContaining([
          "codesearch.index.sandbox.start_failed",
          "codesearch.index.sandbox.start_marker_taken",
        ]),
      )
    })

    it("logs the reason of a task that did not start also when it stopped after the deadline", async () => {
      runner = async (_configUrl, runTask) => {
        runTask.state = "failedToStartLate"
      }
      expect((await run({ runMs: 10 * 60_000 })).status).toBe("timeout")
      expect(events.map((event) => event["step"])).toContain(
        "codesearch.index.sandbox.start_failed",
      )
    })

    it("logs at most 300 characters of the reason of a task that did not start", async () => {
      runner = async (_configUrl, runTask) => {
        runTask.state = "longReason"
      }
      await expect(run({ runMs: 10 * 60_000 })).rejects.toThrow(
        IndexRunFailedError,
      )
      const reason = events.find(
        (event) => event["step"] === "codesearch.index.sandbox.start_failed",
      )?.["stoppedReason"]
      expect(reason).toMatch(/^ResourceInitializationError: x+$/)
      expect(String(reason)).toHaveLength(300)
    })

    it("raises the alarm, with no new run, when a task that did not start has a start marker", async () => {
      runner = async (configUrl, runTask) => {
        // Another party read the config and put the marker.
        await putMarker(await getConfig(configUrl))
        runTask.state = "noCapacity"
      }
      const error: unknown = await run().catch((caught) => caught)
      expect(error).toBeInstanceOf(IndexRunFailedError)
      expect(String(error)).toMatch(/start marker/)
      // The task never ran, so the alarm has no exit code.
      expect(events).toContainEqual(
        expect.objectContaining({
          level: "error",
          step: "codesearch.index.sandbox.start_marker_taken",
        }),
      )
      expect(runTaskBodies).toHaveLength(1)
      expect(await s3Server.keys()).toEqual([])
    })
  })
})

describe("presignRunUrls", () => {
  const runId = "0123456789abcdef0123456789abcdef"
  const awsClient = () => {
    vi.stubEnv("AWS_ENDPOINT_URL_S3", "")
    vi.stubEnv("AWS_REGION", "us-west-2")
    vi.stubEnv("AWS_ACCESS_KEY_ID", credentials.accessKeyId)
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", credentials.secretAccessKey)
    return s3Client()
  }

  it("gives URLs on the regional S3 host that the production schema accepts", async () => {
    const deadline = new Date(Date.now() + 600_000)
    const urls = await presignRunUrls({
      s3: awsClient(),
      bucket: "ctxpipe-index-runs",
      runId,
      deadline,
    })
    const config = indexRunConfigSchema.parse({
      version: 1,
      runId,
      deadline: deadline.toISOString(),
      zoekt: { repoId: 7, name: zoekt.zoektName },
      ...urls.config,
    })
    const host = "ctxpipe-index-runs.s3.us-west-2.amazonaws.com"
    expect(new URL(config.tarball.getUrl).host).toBe(host)
    expect(new URL(urls.configGetUrl).host).toBe(host)
    expect(
      Number(new URL(urls.configGetUrl).searchParams.get("X-Amz-Expires")),
    ).toBe(300)
    // The two single-use PUTs: the start marker and the Zoekt shards.
    for (const url of [config.startMarker.putUrl, config.outputs.zoekt.putUrl])
      expect(
        new URL(url).searchParams.get("X-Amz-SignedHeaders"),
        new URL(url).pathname,
      ).toContain("if-none-match")
  })

  it("ends each URL at the deadline or before it, from its own signing time, and signs no URL after it", async () => {
    const deadline = new Date(Date.now() + 120_700)
    const urls = await presignRunUrls({
      s3: awsClient(),
      bucket: "ctxpipe-index-runs",
      runId,
      deadline,
    })
    for (const url of [
      urls.config.tarball.getUrl,
      urls.config.startMarker.putUrl,
      urls.config.outputs.zoekt.putUrl,
      urls.config.outputs.shards.putUrl,
      urls.config.outputs.report.putUrl,
      urls.configGetUrl,
    ]) {
      const params = new URL(url).searchParams
      // X-Amz-Date is the signing time, in whole seconds (YYYYMMDDTHHMMSSZ).
      const signed = Date.parse(
        (params.get("X-Amz-Date") ?? "").replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      )
      const expiresAt = signed + Number(params.get("X-Amz-Expires")) * 1000
      expect(expiresAt).toBeLessThanOrEqual(deadline.getTime())
    }
    await expect(
      presignRunUrls({
        s3: awsClient(),
        bucket: "ctxpipe-index-runs",
        runId,
        deadline: new Date(Date.now() + 500),
      }),
    ).rejects.toThrow(IndexRunFailedError)
  })

  it("refuses a client that signs a checksum into a PUT URL", async () => {
    // The checksum of an empty body: S3 would refuse each output upload.
    const client = new S3Client({ region: "us-west-2", credentials })
    await expect(
      presignRunUrls({
        s3: client,
        bucket: "ctxpipe-index-runs",
        runId,
        deadline: new Date(Date.now() + 60_000),
      }),
    ).rejects.toThrow(/checksum/)
  })
})
