import { writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SpanStatusCode } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"

import { runDirect } from "../../test/directSandbox.js"
import type { SandboxRunner } from "../sandbox/checkoutSandbox.js"
import { CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY } from "./memoryFitError.js"
import { runScipIndexer as runScipIndexerIn } from "./scipIndexers.js"

// The indexers of these tests run directly, not in the checkout sandbox:
// the sandbox needs root in the codesearch image (scipIndexers.sandbox.test.ts).
const runScipIndexer = (input: Parameters<typeof runScipIndexerIn>[0]) =>
  runScipIndexerIn({ sandbox: runDirect, ...input })

// config/paths.js reads REPO_CACHE_DIR when it loads: the scope folders of
// these tests are in a temp root.
const { cacheRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "scip-cache-"))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("INDEXER_CACHE_DIR", join(root, "indexer-cache"))
  return { cacheRoot: root }
})

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})

beforeAll(() => provider.register())
afterEach(() => exporter.reset())
afterAll(async () => {
  vi.unstubAllGlobals()
  await provider.shutdown()
  await rm(cacheRoot, { recursive: true, force: true })
})

it("records the peak memory of each indexer job on a span", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scip-resources-"))
  const checkoutPath = join(directory, "checkout")
  const shardPath = join(directory, "shards", "debian.scip")
  await mkdir(checkoutPath)
  await mkdir(join(directory, "shards"))
  const sandbox: SandboxRunner = async (job) => {
    writeFileSync(job.argv.at(-1) as string, "index")
    const result = {
      exitCode: 0,
      stdout: "",
      stderr: "",
      overMemoryLimit: false,
      peakRssMb: 3072,
    }
    await job.collect?.(result)
    return result
  }
  try {
    await runScipIndexer({
      orgId: "org_test",
      repoId: "repo_test",
      indexerId: "debian",
      checkoutPath,
      shardPath,
      sandbox,
    })
    const span = exporter
      .getFinishedSpans()
      .find((s) => s.name === "scip.indexer.process")
    expect(span?.attributes).toMatchObject({
      "scip.indexer": "debian",
      "process.exit.code": 0,
      "scip.process.max_rss_mb": 3072,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const usage = () => ({
  maxRSS: 1024 * 1024,
  cpuTime: { user: 1000n, system: 0n, total: 1000n },
})

async function processSpanOf(spawn: () => unknown) {
  const directory = await mkdtemp(join(tmpdir(), "scip-resources-"))
  const checkoutPath = join(directory, "checkout")
  await mkdir(checkoutPath)
  vi.stubGlobal("Bun", { spawn: vi.fn(spawn) })
  try {
    await expect(
      runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "debian",
        checkoutPath,
        shardPath: join(directory, "debian.scip"),
      }),
    ).rejects.toThrow()
    return exporter
      .getFinishedSpans()
      .find((s) => s.name === "scip.indexer.process")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

it("marks the process span as an error when the indexer runs out of memory", async () => {
  const span = await processSpanOf(() => ({
    exited: Promise.resolve(137),
    stdout: null,
    stderr: null,
    resourceUsage: usage,
  }))
  expect(span?.status.code).toBe(SpanStatusCode.ERROR)
  expect(span?.attributes["process.exit.code"]).toBe(137)
  expect(span?.events.map((event) => event.name)).toContain("exception")
})

it("marks the process span as an error when the indexer does not start", async () => {
  const span = await processSpanOf(() => {
    throw new Error("ENOENT: debian-lsp")
  })
  expect(span?.status.code).toBe(SpanStatusCode.ERROR)
  expect(span?.events.map((event) => event.name)).toContain("exception")
})

it("fails with the memory-fit error when the sandbox stops the job above its memory limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scip-resources-"))
  const checkoutPath = join(directory, "checkout")
  await mkdir(checkoutPath)
  // The sandbox stopped the job above its memory limit.
  const sandbox: SandboxRunner = async () => ({
    exitCode: 137,
    stdout: "",
    stderr: "",
    overMemoryLimit: true,
    peakRssMb: 900,
  })
  try {
    await expect(
      runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "debian",
        checkoutPath,
        shardPath: join(directory, "debian.scip"),
        sandbox,
      }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
