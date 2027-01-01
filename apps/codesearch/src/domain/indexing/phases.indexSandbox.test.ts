import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"

import { SpanStatusCode, trace } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { initLogger } from "evlog"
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

import type { Db } from "../../db/client.js"
import { git } from "../../test/gitHttpServer.js"
import { tar, zoektShard } from "../../test/indexSandboxFixtures.js"
import { startS3Server } from "../../test/s3Server.js"

// config/paths.js reads these variables when it loads.
const { zoektDir, repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const zoektDir = testDataFolder("zoekt-index-sandbox-path")
  const repoCache = testDataFolder("repo-cache-sandbox-path")
  vi.stubEnv("ZOEKT_INDEX_DIR", zoektDir)
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { zoektDir, repoCache }
})

import { decodeScipIndex, encodeScipIndex } from "../graph/scipProto.js"
import {
  type IndexRunConfig,
  indexRunConfigSchemaWith,
  type IndexRunReport,
  shardTarballEntry,
} from "../indexSandbox/contract.js"
import { runIndexSandbox } from "../indexSandbox/indexRun.js"
import {
  indexRunDir,
  repoCheckoutPath,
  scipLangShardPath,
} from "../repositories/paths.js"
import {
  closeZoektDirs,
  prepareRepositoryScope,
} from "../repositories/scopeLayout.js"
import { useSandboxRunner } from "../sandbox/checkoutSandbox.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import {
  type IndexPhaseRepoContext,
  phaseDetectLanguages,
  phaseMergeScip,
  phaseScipLanguage,
  phaseZoekt,
} from "./phases.js"

const loopbackConfig = indexRunConfigSchemaWith({ loopbackHttpForTests: true })

/**
 * The real broker, with the loopback config schema of the S3 test server and
 * a short poll of ECS. The broker's production config schema refuses each URL
 * that is not on the regional S3 host, and no production entry point can
 * loosen it (contract.test.ts).
 */
const broker: typeof runIndexSandbox = (input) =>
  runIndexSandbox({
    ...input,
    configSchema: loopbackConfig,
    pollMs: 20,
    capacityWaitMs: 20,
  })

/*
 * The index path of ADR-081 decision 9. With the six INDEX_SANDBOX_*
 * settings, the Zoekt phase is the one index run of the checkout in a
 * sandbox task, and the SCIP phases read its outcomes: no index job starts in
 * this container. The job start of this process is a trap: each call fails
 * the test.
 *
 * S3 is the S3 test server. ECS has no local server, and the phases need
 * Bun (git), where msw cannot answer the AWS SDK. So a small HTTP server
 * answers the ECS API with the answers recorded from real tasks
 * (`indexRun.test.ts`), and a fake runner does what the runner does, with
 * only the presigned URLs. The runner e2e (`runner.test.ts`) shows that the
 * real runner gives the index of today's path on the fixtures: here, the
 * broker installs exactly its output.
 */

const ORG = "org_sandboxpath"

type TaskState = "running" | "exit0" | "exitLate" | "noCapacity"
let taskState: TaskState
let runner: (configUrl: string) => Promise<void>
/** The task definition of each RunTask call. */
const startedTasks: string[] = []
let recorded: Record<TaskState | "runtask", Record<string, unknown>>
let s3: Awaited<ReturnType<typeof startS3Server>>
let ecs: Server

/** The ECS API: RunTask starts the fake runner, DescribeTasks answers. */
function ecsServer(): Server {
  return createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const action = String(request.headers["x-amz-target"]).split(".")[1]
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as {
        taskDefinition?: string
        overrides?: {
          containerOverrides: Array<{ environment: Array<{ value: string }> }>
        }
      }
      let answer: unknown
      if (action === "RunTask") {
        startedTasks.push(body.taskDefinition ?? "")
        void runner(
          body.overrides?.containerOverrides[0]?.environment[0]?.value ?? "",
        )
        answer = recorded.runtask
      } else if (action === "DescribeTasks") answer = recorded[taskState]
      response.writeHead(answer ? 200 : 400, {
        "content-type": "application/x-amz-json-1.1",
      })
      response.end(JSON.stringify(answer ?? { message: action }))
    })
  })
}

const settings = () => ({
  INDEX_SANDBOX_CLUSTER: "index-runs",
  INDEX_SANDBOX_CAPACITY_PROVIDER: "index-sandbox-0a1b2c3d",
  INDEX_SANDBOX_SUBNET: "subnet-0aa",
  INDEX_SANDBOX_SECURITY_GROUP: "sg-0bb",
  INDEX_SANDBOX_BUCKET: s3.bucket,
  INDEX_SANDBOX_TASK_FAMILY: "index-sandbox-run",
})

/** A fake runner: the start marker, then `outputs`, then exit 0. */
function fakeRunner(
  outputs: (config: IndexRunConfig) => Promise<{
    report: IndexRunReport
    members: Array<{ name: string; data: Buffer }>
  }>,
) {
  return async (configUrl: string) => {
    const config = loopbackConfig.parse(await (await fetch(configUrl)).json())
    await fetch(config.startMarker.putUrl, {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: "",
    })
    const { report, members } = await outputs(config)
    // The shards of zoekt-index go to their own object, the SCIP indexes to
    // the shard tarball (runner.ts).
    const zoektMembers = members.filter(({ name }) => name.startsWith("zoekt/"))
    if (zoektMembers.length > 0)
      await fetch(config.outputs.zoekt.putUrl, {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: new Uint8Array(tar(zoektMembers)),
      })
    await fetch(config.outputs.shards.putUrl, {
      method: "PUT",
      body: new Uint8Array(
        tar(members.filter(({ name }) => !name.startsWith("zoekt/"))),
      ),
    })
    await fetch(config.outputs.report.putUrl, {
      method: "PUT",
      body: JSON.stringify(report),
    })
    taskState = "exit0"
  }
}

const spans = new InMemorySpanExporter()
const tracerProvider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spans)],
})
const events: Array<Record<string, unknown>> = []
let shared: string
let root: string
/** Each call of the in-container job start. */
const jobStarts: string[] = []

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
  // The trap: an index job in this container fails the test.
  useSandboxRunner(async (job) => {
    jobStarts.push(job.kind)
    throw new Error(`An in-container ${job.kind} job started`)
  })
  s3 = await startS3Server()
  ecs = ecsServer()
  await new Promise<void>((resolve) => ecs.listen(0, "127.0.0.1", resolve))
  await closeZoektDirs([zoektDir])
  const recording = async (name: string) =>
    JSON.parse(
      await readFile(
        join(
          import.meta.dirname,
          "..",
          "indexSandbox",
          "recordings",
          "ecs",
          `${name}.json`,
        ),
        "utf8",
      ),
    ) as Record<string, unknown>
  const exit0 = await recording("describetasks-exit0")
  recorded = {
    runtask: await recording("runtask"),
    running: await recording("describetasks-running"),
    exit0,
    // Made by hand: the recorded exit 0, with the stop times one hour from
    // now, after the deadline of the run.
    exitLate: JSON.parse(
      JSON.stringify(exit0).replace(
        /"(executionStoppedAt|stoppedAt)":[0-9.]+/g,
        `"$1":${Date.now() / 1000 + 3600}`,
      ),
    ) as Record<string, unknown>,
    noCapacity: await recording("describetasks-failed-to-start-no-capacity"),
  }
  root = await mkdtemp(join(repoCache, "clone-"))
  const work = join(root, "work")
  await git(["init", "-q", "-b", "main", work])
  await writeFile(join(work, "go.mod"), "module example.com/app\n")
  await writeFile(join(work, "main.go"), "package main\n")
  const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"]
  await git([...who, "add", "."], work)
  await git([...who, "commit", "-qm", "c"], work)
  // A repository of documents: no language that a SCIP indexer reads.
  await git(["checkout", "-q", "--orphan", "documents"], work)
  await git(["rm", "-rfq", "."], work)
  await writeFile(join(work, "notes.md"), "# Notes\n")
  await git([...who, "add", "."], work)
  await git([...who, "commit", "-qm", "d"], work)
  shared = join(root, "shared.git")
  await git(["clone", "-q", "--bare", work, shared])
})

beforeEach(() => {
  s3.stubEnv("prod")
  vi.stubEnv(
    "AWS_ENDPOINT_URL_ECS",
    `http://127.0.0.1:${(ecs.address() as AddressInfo).port}`,
  )
  for (const [name, value] of Object.entries(settings()))
    vi.stubEnv(name, value)
  taskState = "running"
  events.length = 0
  jobStarts.length = 0
  startedTasks.length = 0
  spans.reset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv("ZOEKT_INDEX_DIR", zoektDir)
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
})

afterAll(async () => {
  ecs?.close()
  await s3?.stop()
  await tracerProvider.shutdown()
  await removeJobTrees([zoektDir])
  await removeJobTrees([repoCache])
})

async function context(
  repoId: string,
  branch = "main",
): Promise<IndexPhaseRepoContext> {
  const checkoutKey = `rev:${"c".repeat(40)}`
  await prepareRepositoryScope(ORG, repoId)
  const checkout = repoCheckoutPath(ORG, repoId, "checkout")
  await git(["worktree", "add", "-q", "--detach", checkout, branch], shared)
  return {
    // A revision key writes no repository step, so no database is needed.
    db: {} as Db,
    orgId: ORG,
    repoId,
    repoGitUrl: "https://example.com/team/app.git",
    checkoutKey,
    clonePath: checkout,
    sharedClonePath: shared,
    scipIndexPath: join(root, `${repoId}.scip`),
    zoektRepoId: 7,
    zoektName: zoektRepositoryName({ orgId: ORG, repoId, checkoutKey }),
    repoName: "team/app",
    repoUrl: "https://example.com/team/app",
  }
}

const goIndex = encodeScipIndex({ documents: [{ relativePath: "main.go" }] })

describe("the task definition of an index run", () => {
  const small = "index-sandbox-zoekt-run"

  it.each([
    [
      "the small image, for a checkout with no SCIP language",
      "documents",
      small,
      small,
    ],
    [
      "the full image, for a checkout with a SCIP language",
      "main",
      small,
      "index-sandbox-run",
    ],
    [
      "the full image, when the deploy has no small image",
      "documents",
      undefined,
      "index-sandbox-run",
    ],
  ])("is %s", async (_case, branch, zoektFamily, expected) => {
    vi.stubEnv("INDEX_SANDBOX_ZOEKT_TASK_FAMILY", zoektFamily)
    const ctx = await context(
      `repo_${randomUUID().replaceAll("-", "")}`,
      branch,
    )
    // The task ends with no instance: the test reads only which one started.
    runner = async () => {
      taskState = "noCapacity"
    }
    await expect(phaseZoekt(ctx, broker)).rejects.toThrow(/No instance/)
    expect(new Set(startedTasks)).toEqual(new Set([expected]))
  })
})

describe("the sandbox path of the index phases", () => {
  it("indexes the checkout in one sandbox run, with no in-container job", async () => {
    const ctx = await context("repo_sandboxa")
    const zoekt = { zoektRepoId: ctx.zoektRepoId, zoektName: ctx.zoektName }
    runner = fakeRunner(async (config) => {
      const tarball = execFileSync("tar", ["-t"], {
        input: Buffer.from(
          await (await fetch(config.tarball.getUrl)).arrayBuffer(),
        ),
      }).toString()
      expect(tarball.split("\n")).toContain("main.go")
      return {
        report: {
          version: 1,
          runId: config.runId,
          indexers: [
            { indexer: "go", outcome: "indexed", durationMs: 40 },
            {
              indexer: "java",
              outcome: "skipped",
              skipReason: "build_failed",
              issue: {
                kind: "incomplete",
                missing: 1,
                total: 1,
                timedOut: 0,
                gaps: ["build_offline"],
              },
              skips: { build_failed: 1 },
              durationMs: 30,
            },
            {
              indexer: "python",
              outcome: "failed",
              failure: { class: "exit", exitCode: 1 },
              durationMs: 20,
            },
            { indexer: "zoekt", outcome: "indexed", durationMs: 10 },
          ],
          totalMs: 120,
        },
        members: [
          { name: shardTarballEntry.scip("go"), data: Buffer.from(goIndex) },
          {
            name: shardTarballEntry.zoekt(0),
            data: await zoektShard(join(root, "shard-a"), zoekt),
          },
        ],
      }
    })

    // The shards of the checkout before the run. The Zoekt phase changes
    // none of them: each SCIP phase installs its own.
    const shard = (language: string) =>
      scipLangShardPath(ORG, ctx.repoId, language, ctx.checkoutKey)
    for (const language of ["go", "java", "python"])
      await writeFile(shard(language), `kept ${language}`)

    // The phases run under the span of the index run, as under the request
    // of each phase in production.
    await trace
      .getTracer("test")
      .startActiveSpan("index-run", async (parent) => {
        await phaseZoekt(ctx, broker)
        parent.end()
      })
    for (const language of ["go", "java", "python"])
      expect(await readFile(shard(language), "utf8")).toBe(`kept ${language}`)
    const detected = ["go", "java", "python", "rust"]
    const scip = (language: string) =>
      phaseScipLanguage(ctx, { language, detectedLanguages: detected })
    await expect(scip("go")).resolves.toEqual({})
    // A second try of a phase installs the same shard.
    await expect(scip("go")).resolves.toEqual({})
    await expect(scip("java")).resolves.toEqual({
      issue:
        "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed. The build cannot download its plugins or dependencies, because indexers run with no network.",
    })
    await expect(scip("python")).rejects.toThrow(
      'SCIP indexer "python" failed with exit code 1 in the index run',
    )
    await expect(scip("rust")).rejects.toThrow(
      "The index run of this commit gave no outcome for rust",
    )
    expect(jobStarts).toEqual([])

    // The Zoekt shard of the run, under its real name, in cold.
    expect(
      (await readdir(zoektDir)).filter((name) =>
        name.startsWith(encodeURIComponent(ctx.zoektName)),
      ),
    ).toEqual([`${encodeURIComponent(ctx.zoektName)}_v16.00000.zoekt`])
    // The SCIP shards: the run's own bytes, an empty shard for a skip, and
    // none for a failure. The merge of today reads them.
    expect(await readFile(shard("go"))).toEqual(Buffer.from(goIndex))
    expect(decodeScipIndex(await readFile(shard("java")))).toEqual({
      documents: [],
      externalSymbols: [],
    })
    await expect(readFile(shard("python"))).rejects.toThrow(/ENOENT/)
    await phaseMergeScip(ctx, { detectedLanguages: ["go", "java"] })
    // The merge deletes the run folder: its copies are of no more use.
    await expect(
      readdir(indexRunDir(ORG, ctx.repoId, ctx.checkoutKey)),
    ).rejects.toThrow(/ENOENT/)
    expect(
      decodeScipIndex(await readFile(ctx.scipIndexPath)).documents?.map(
        (document) => (document as { relativePath: string }).relativePath,
      ),
    ).toEqual(["main.go"])
    // Each object of the run is deleted: only the shard store keeps keys.
    expect(
      (await s3.keys()).filter((key) => /^[0-9a-f]{32}\//.test(key)),
    ).toEqual([])

    // Telemetry: the span of the run is under the index run, and the spans
    // of the report under it. The SCIP phases keep their events.
    const finished = spans.getFinishedSpans()
    const run = finished.find((span) => span.name === "index.sandbox.run")
    const parent = finished.find((span) => span.name === "index-run")
    expect(run?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId)
    expect(
      finished
        .filter(
          (span) =>
            span.parentSpanContext?.spanId === run?.spanContext().spanId,
        )
        .map((span) => [span.name, span.status.code]),
    ).toEqual([
      ["scip.indexer.process", SpanStatusCode.UNSET],
      ["scip.indexer.process", SpanStatusCode.UNSET],
      ["scip.indexer.process", SpanStatusCode.ERROR],
      ["zoekt.index", SpanStatusCode.UNSET],
    ])
    expect(
      events
        .filter((event) => event.step === "codesearch.index.scip.skipped")
        .map(({ indexerId, reason }) => [indexerId, reason]),
    ).toEqual([["java", "build_failed"]])
    expect(
      events
        .filter((event) => event.step === "codesearch.index.phase.end")
        .map(({ phase, error }) => [phase, error !== undefined]),
    ).toEqual([
      ["zoekt", false],
      ["scip:go", false],
      ["scip:go", false],
      ["scip:java", false],
      ["scip:python", true],
      ["scip:rust", true],
      ["scip_merge", false],
    ])
  })

  it("skips each language with timeout when the run passes its deadline, and fails the Zoekt phase", async () => {
    const ctx = await context("repo_sandboxb")
    runner = async () => {
      taskState = "exitLate"
    }

    await expect(phaseZoekt(ctx, broker)).rejects.toThrow(
      "The index run did not end before its deadline",
    )
    await expect(
      phaseScipLanguage(ctx, { language: "go", detectedLanguages: ["go"] }),
    ).resolves.toEqual({
      issue:
        "Code intelligence (go) is missing. The indexer did not end in its time limit.",
    })
    expect(
      decodeScipIndex(
        await readFile(
          scipLangShardPath(ORG, ctx.repoId, "go", ctx.checkoutKey),
        ),
      ),
    ).toEqual({ documents: [], externalSymbols: [] })
    expect(jobStarts).toEqual([])
  })

  it("skips each language with no_capacity when no instance could launch for any attempt, and fails the Zoekt phase", async () => {
    const ctx = await context("repo_sandboxe")
    runner = async () => {
      taskState = "noCapacity"
    }

    await expect(phaseZoekt(ctx, broker)).rejects.toThrow(
      "No instance could launch for the index run before its deadline",
    )
    await expect(
      phaseScipLanguage(ctx, { language: "go", detectedLanguages: ["go"] }),
    ).resolves.toEqual({
      issue:
        "Go code intelligence is missing. No sandbox could start for the index run in its time limit, and the next index run tries again.",
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        step: "codesearch.index.scip.skipped",
        indexerId: "go",
        reason: "no_capacity",
      }),
    )
    expect(jobStarts).toEqual([])
  })

  // On a partial ingest, detect selects a language only when the change
  // touches it or its shard is missing: a language that it does not select
  // keeps its shard, as on the in-container path.
  it("keeps the shard of a language that a partial ingest does not select", async () => {
    const ctx = await context("repo_sandboxd")
    const shard = scipLangShardPath(ORG, ctx.repoId, "go", ctx.checkoutKey)
    await writeFile(shard, "kept go")
    runner = fakeRunner(async (config) => ({
      report: {
        version: 1,
        runId: config.runId,
        indexers: [
          {
            indexer: "go",
            outcome: "failed",
            failure: { class: "memory" },
            durationMs: 40,
          },
          { indexer: "zoekt", outcome: "indexed", durationMs: 10 },
        ],
        totalMs: 60,
      },
      members: [
        {
          name: shardTarballEntry.zoekt(0),
          data: await zoektShard(join(root, "shard-d"), {
            zoektRepoId: ctx.zoektRepoId,
            zoektName: ctx.zoektName,
          }),
        },
      ],
    }))

    await phaseZoekt(ctx, broker)
    await expect(
      phaseDetectLanguages(ctx, {
        ingestMode: "partial",
        // A Python path: the checkout has no Python.
        changedPaths: ["app.py"],
        deletedPaths: [],
        renames: [],
      }),
    ).resolves.toEqual({ detectedLanguages: ["go"], languagesToIndex: [] })
    expect(await readFile(shard, "utf8")).toBe("kept go")
    expect(jobStarts).toEqual([])
  })

  // The control of the trap: with no setting, the phases run their jobs in
  // this container, so the trap fires.
  it("runs the jobs in this container with none of the settings", async () => {
    const ctx = await context("repo_sandboxc")
    for (const name of Object.keys(settings())) vi.stubEnv(name, "")

    await expect(phaseZoekt(ctx, broker)).rejects.toThrow(
      "An in-container zoekt job started",
    )
    expect(jobStarts).toEqual(["zoekt"])
  })
})
