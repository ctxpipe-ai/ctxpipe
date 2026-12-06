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

import { startS3Server } from "../../test/s3Server.js"
import { s3Client } from "../store/shardStore.js"
import {
  INDEX_RUN_CONFIG_URL_ENV,
  INDEX_SANDBOX_CONTAINER_NAME,
  INDEX_SANDBOX_EXIT_CODE,
  type IndexRunConfig,
  indexRunConfigSchema,
  indexRunConfigSchemaWith,
  shardTarballEntry,
} from "./contract.js"
import {
  IndexRunFailedError,
  presignRunUrls,
  runIndexSandbox,
} from "./indexRun.js"

/*
 * The broker side of an index run (ADR-081, decision 2): the checkout
 * tarball, the config object, the run-task call, the wait, the stop at the
 * deadline, and the output. S3 is a real S3-compatible server (versitygw).
 * ECS has no local server, so msw answers its HTTP API, and a fake runner
 * does what the runner does: it uses only the presigned URLs.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const loopbackConfig = indexRunConfigSchemaWith({ loopbackHttpForTests: true })
const zoekt = { zoektRepoId: 7, zoektName: "ctxpipe:v1:org:org_a:repo:repo_b" }
const credentials = {
  accessKeyId: "AKIDTEST",
  secretAccessKey: "ecs-test-secret",
}

let s3Server: Awaited<ReturnType<typeof startS3Server>>
let root: string
let sharedClone: string
let commit: string
let shard: Buffer
const events: Array<Record<string, unknown>> = []

/** What the fake ECS saw, and what each task does. */
type Task = {
  arn: string
  status: "PROVISIONING" | "RUNNING" | "STOPPED"
  exitCode?: number
  stopReason?: string
}
let tasks: Task[]
let runTaskBodies: Array<Record<string, unknown>>
let stopTaskBodies: Array<Record<string, unknown>>
/** The runner of the next task: it gets the config URL. */
let runner: (configUrl: string, task: Task) => Promise<void>

const ecsServer = setupServer(
  http.post("https://ecs.us-west-2.amazonaws.com/", async ({ request }) => {
    const target = request.headers.get("x-amz-target") ?? ""
    const body = (await request.json()) as Record<string, unknown>
    const json = (value: Record<string, unknown>) =>
      HttpResponse.json(value, {
        headers: { "content-type": "application/x-amz-json-1.1" },
      })
    if (target.endsWith(".RunTask")) {
      runTaskBodies.push(body)
      const task: Task = {
        arn: `arn:aws:ecs:us-west-2:000000000000:task/c/${tasks.length + 1}`,
        status: "PROVISIONING",
      }
      tasks.push(task)
      const overrides = body["overrides"] as {
        containerOverrides: Array<{ environment: Array<{ value: string }> }>
      }
      const configUrl =
        overrides.containerOverrides[0]?.environment[0]?.value ?? ""
      void runner(configUrl, task).catch((error: unknown) => {
        task.status = "STOPPED"
        task.exitCode = 99
        task.stopReason = String(error)
      })
      return json({
        tasks: [{ taskArn: task.arn, lastStatus: task.status }],
        failures: [],
      })
    }
    if (target.endsWith(".DescribeTasks")) {
      const arns = body["tasks"] as string[]
      return json({
        tasks: tasks
          .filter((task) => arns.includes(task.arn))
          .map((task) => ({
            taskArn: task.arn,
            lastStatus: task.status,
            stoppedReason: task.stopReason,
            containers: [
              { name: INDEX_SANDBOX_CONTAINER_NAME, exitCode: task.exitCode },
            ],
          })),
        failures: [],
      })
    }
    if (target.endsWith(".StopTask")) {
      stopTaskBodies.push(body)
      const task = tasks.find((each) => each.arn === body["task"])
      if (task) {
        task.status = "STOPPED"
        task.stopReason = "Task stopped by user"
      }
      return json({ task: { taskArn: task?.arn, lastStatus: "STOPPED" } })
    }
    return HttpResponse.json(
      { message: `unexpected ${target}` },
      { status: 400 },
    )
  }),
)

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
    },
  }).trim()

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`
}

/** A POSIX ustar archive, as the runner writes it. */
function ustar(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = []
  for (const { name, data } of entries) {
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, "utf8")
    header.write(octal(0o644, 8), 100, "ascii")
    header.write(octal(0, 8), 108, "ascii")
    header.write(octal(0, 8), 116, "ascii")
    header.write(octal(data.length, 12), 124, "ascii")
    header.write(octal(0, 12), 136, "ascii")
    header.write("0", 156, "ascii")
    header.write("ustar\u000000", 257, "binary")
    header.fill(" ", 148, 156)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
    parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)])
}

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

const putMarker = (config: IndexRunConfig) =>
  fetch(config.startMarker.putUrl, {
    method: "PUT",
    headers: { "If-None-Match": "*" },
    body: "",
  })

/** The runner of the contract: marker, checkout, outputs, exit 0. */
async function honestRunner(configUrl: string, task: Task): Promise<void> {
  task.status = "RUNNING"
  const config = await getConfig(configUrl)
  const marker = await putMarker(config)
  if (marker.status === 412) {
    task.status = "STOPPED"
    task.exitCode = INDEX_SANDBOX_EXIT_CODE.startMarkerTaken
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
  const shards = ustar([
    { name: shardTarballEntry.scip("go"), data: Buffer.from("scip of go") },
    { name: shardTarballEntry.zoekt(0), data: shard },
  ])
  const put = async (url: string, body: BodyInit) => {
    const response = await fetch(url, { method: "PUT", body })
    if (!response.ok) throw new Error(`PUT gave ${response.status}`)
  }
  await put(config.outputs.shards.putUrl, new Blob([new Uint8Array(shards)]))
  await put(config.outputs.report.putUrl, JSON.stringify(report(config.runId)))
  task.status = "STOPPED"
  task.exitCode = INDEX_SANDBOX_EXIT_CODE.ok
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
function run(overrides: { runMs?: number } = {}) {
  outputCount += 1
  return runIndexSandbox({
    target: target(),
    sharedClonePath: sharedClone,
    commit,
    zoekt,
    outputDir: join(root, `output-${outputCount}`),
    runMs: overrides.runMs ?? 30_000,
    pollMs: 20,
    configSchema: loopbackConfig,
  })
}

beforeAll(async () => {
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
  const index = join(root, "zoekt-index")
  await mkdir(index)
  const meta = join(root, "meta.json")
  await writeFile(
    meta,
    JSON.stringify({
      ID: zoekt.zoektRepoId,
      Name: zoekt.zoektName,
      URL: "",
      Branches: [{ Name: "HEAD", Version: "" }],
    }),
  )
  execFileSync("zoekt-index", ["-index", index, "-meta", meta, source])
  const [file] = await readdir(index)
  shard = await readFile(join(index, file ?? ""))
})

beforeEach(() => {
  s3Server.stubEnv("unused")
  tasks = []
  runTaskBodies = []
  stopTaskBodies = []
  events.length = 0
  runner = honestRunner
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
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
      config.outputs.shards.putUrl,
      config.outputs.report.putUrl,
    ]
    const paths = urls.map((url) => new URL(url).pathname)
    expect(new Set(paths).size).toBe(4)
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
      for (let tries = 0; tries < 200; tries += 1) {
        replay = (await fetch(configUrl)).status
        if (replay === 404) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      task.status = "STOPPED"
      task.exitCode = 1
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
      task.status = "STOPPED"
      task.exitCode = 1
    }
    await expect(run()).rejects.toBeInstanceOf(IndexRunFailedError)
    expect(withoutHeader).toBe(403)
    expect(second).toBe(412)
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
    const error = await run().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(IndexRunFailedError)
    expect(String(error)).toMatch(/start marker/)
    expect(events).toContainEqual(
      expect.objectContaining({
        level: "error",
        step: "codesearch.index.sandbox.start_marker_taken",
      }),
    )
    expect(await s3Server.keys()).toEqual([])
    expect(await readdir(root)).not.toContain(`output-${outputCount}`)
  })

  it("fails a run with another exit code, and reads no output", async () => {
    runner = async (configUrl, task) => {
      await honestRunner(configUrl, task)
      task.exitCode = 1
    }
    await expect(run()).rejects.toThrow(/exit code 1/)
    expect(await s3Server.keys()).toEqual([])
  })

  it("refuses output that fails the strict reader", async () => {
    runner = async (configUrl, task) => {
      const config = await getConfig(configUrl)
      await putMarker(config)
      await fetch(config.outputs.shards.putUrl, {
        method: "PUT",
        body: new Uint8Array(
          ustar([{ name: "scip/../../escape", data: Buffer.from("x") }]),
        ),
      })
      await fetch(config.outputs.report.putUrl, {
        method: "PUT",
        body: JSON.stringify(report(config.runId)),
      })
      task.status = "STOPPED"
      task.exitCode = 0
    }
    await expect(run()).rejects.toThrow(/unexpected entry name/)
    expect(await s3Server.keys()).toEqual([])
  })

  it("stops a run at its deadline, and reports it as a timeout", async () => {
    runner = async (_, task) => {
      task.status = "RUNNING"
    }
    const result = await run({ runMs: 300 })
    expect(result.status).toBe("timeout")
    expect(stopTaskBodies).toEqual([
      expect.objectContaining({ cluster: "index-runs", task: tasks[0]?.arn }),
    ])
    expect(await s3Server.keys()).toEqual([])
  })

  it("stops the task when the broker fails while the task runs", async () => {
    runner = async (_, task) => {
      task.status = "RUNNING"
    }
    ecsServer.use(
      http.post("https://ecs.us-west-2.amazonaws.com/", async ({ request }) => {
        if (
          !(request.headers.get("x-amz-target") ?? "").endsWith(
            ".DescribeTasks",
          )
        )
          return undefined
        if (stopTaskBodies.length === 0)
          return HttpResponse.json({ message: "throttled" }, { status: 400 })
        return undefined
      }),
    )
    await expect(run()).rejects.toThrow(/throttled/)
    expect(stopTaskBodies).toHaveLength(1)
    expect(await s3Server.keys()).toEqual([])
    ecsServer.resetHandlers()
  })

  it("fails when ECS starts no task, and deletes the run objects", async () => {
    ecsServer.use(
      http.post("https://ecs.us-west-2.amazonaws.com/", () =>
        HttpResponse.json(
          { tasks: [], failures: [{ reason: "RESOURCE:CPU" }] },
          { headers: { "content-type": "application/x-amz-json-1.1" } },
        ),
      ),
    )
    await expect(run()).rejects.toThrow(/RESOURCE:CPU/)
    expect(await s3Server.keys()).toEqual([])
    ecsServer.resetHandlers()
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
    expect(
      new URL(config.startMarker.putUrl).searchParams.get(
        "X-Amz-SignedHeaders",
      ),
    ).toContain("if-none-match")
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
