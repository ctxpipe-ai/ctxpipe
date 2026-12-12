import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { repositoryScopeDir, scopeKeyPath } from "../../config/paths.js"
import { writeCompilationDatabase } from "../../test/compilationDatabase.js"
import { decodeScipIndex } from "../graph/scipProto.js"
import { detectLanguages } from "../indexing/detectLanguages.js"
import {
  runScipIndexer,
  type ScipRunRecord,
  scipIssueText,
  withScipRunRecord,
} from "../indexing/scipIndexers.js"
import { repoCheckoutPath, scipLangShardPath } from "../repositories/paths.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { checkStagedShards } from "../zoekt/shardMetadata.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import { zoektIndexArgv } from "../zoekt/zoektIndex.js"
import {
  INDEX_RUN_CONFIG_URL_ENV,
  INDEX_SANDBOX_EXIT_CODE,
  indexRunReportSchema,
  shardTarballEntry,
} from "./contract.js"

// The runner of an index run (ADR-081), end to end in the codesearch image:
// the entry of the task as a non-root uid with Bun, the real indexers and
// zoekt-index, the jobs with no wrapper, and the uploads. The runner is a
// separate process, so the bucket is a real HTTP server on loopback (msw cannot reach another process). The same checkout then
// goes through today's path (the checkout sandbox, as root), and each SCIP
// shard must hold the same documents and symbols.

// config/paths.js reads REPO_CACHE_DIR when it loads: today's path runs in a
// test data folder of the data volume, as the real indexer tests do.
const { cacheRoot } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const root = testDataFolder("repo-cache-index-run")
  vi.stubEnv("REPO_CACHE_DIR", root)
  return { cacheRoot: root }
})

const RUNNER_UID = 10001
const zoekt = {
  repoId: 4242,
  name: zoektRepositoryName({ orgId: "org_runnertest", repoId: "repo_runner" }),
}
const fixtures = fileURLToPath(
  new URL("../../../test/fixtures/offline/", import.meta.url),
)

/**
 * A checkout with each offline fixture: Go, TypeScript, Python, Rust, C,
 * Ruby, Dart and Debian index; Java (no download), C# and PHP (no vendor
 * folder) skip.
 */
let checkoutTar: string
let scratch: string
/** The work folder of the full run, so that its checkout path is known. */
let runWork: string

/**
 * scip-clang needs a compilation database with absolute paths, so each
 * checkout of the C fixture gets its own.
 */
const clangCommands = [
  {
    file: "clang/main.c",
    arguments: ["cc", "-c", "clang/main.c", "-o", "clang/main.o"],
  },
]

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "index-run-test-"))
  runWork = mkdtempSync(join(tmpdir(), "index-run-work-"))
  const checkout = join(scratch, "checkout")
  for (const fixture of [
    "go",
    "ts",
    "python",
    "java-maven",
    "rust",
    "clang",
    "ruby",
    "dotnet",
    "dart",
    "php",
    "debian",
  ])
    cpSync(join(fixtures, fixture), join(checkout, fixture), {
      recursive: true,
    })
  // The checkout path of the runner: the checkout of its one repository
  // (runner.ts) in the repository cache of its work folder. The scope folder
  // name comes from the key of that cache, so the test makes the key and
  // gives it to the runner user.
  const runCache = join(runWork, "repo-cache")
  const runnerCheckout = join(
    repositoryScopeDir("org_indexrun", "repo_indexrun", runCache),
    relative(
      repositoryScopeDir("org_indexrun", "repo_indexrun"),
      repoCheckoutPath("org_indexrun", "repo_indexrun"),
    ),
  )
  for (const path of [scopeKeyPath(runCache), runCache, runWork])
    chownSync(path, RUNNER_UID, RUNNER_UID)
  writeFileSync(
    join(checkout, "compile_commands.json"),
    JSON.stringify(
      clangCommands.map((entry) => ({ directory: runnerCheckout, ...entry })),
    ),
  )
  checkoutTar = join(scratch, "checkout.tar")
  const tar = spawnSync("tar", ["-cf", checkoutTar, "-C", checkout, "."])
  expect(tar.status).toBe(0)
})

afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true })
  // The files of the runner user, in the sticky /tmp: that user removes them.
  expect(
    spawnSync("rm", ["-rf", runWork], { uid: RUNNER_UID, gid: RUNNER_UID })
      .status,
  ).toBe(0)
  await removeJobTrees([cacheRoot])
})

type Recorded = {
  method: string
  path: string
  headers: IncomingMessage["headers"]
  body: Buffer
}

/** The bucket of the run, on loopback. It records each request. */
async function startServer(
  options: {
    markerThere?: boolean
    /** The config response starts and never ends. */
    configStalls?: boolean
    /** The config GET gives this status (403: a deleted object, read with no list right). */
    configStatus?: number
    checkout?: string
    deadlineMs?: number
    /** The PUT of the Zoekt object waits for this, and then gives this status. */
    zoektPut?: () => Promise<number | undefined>
  } = {},
) {
  const runId = randomBytes(16).toString("hex")
  const objects = new Map<string, Buffer>()
  if (options.markerThere) objects.set("/run/started", Buffer.alloc(0))
  const requests: Recorded[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0] as string
      const body = Buffer.concat(chunks)
      requests.push({
        method: req.method ?? "",
        path,
        headers: req.headers,
        body,
      })
      if (req.method === "GET" && path === "/run/config.json") {
        if (options.configStalls) res.write('{"version":1')
        else if (options.configStatus) {
          res.statusCode = options.configStatus
          res.end()
        } else res.end(JSON.stringify(config))
      } else if (req.method === "GET" && path === "/run/checkout.tar") {
        res.end(readFileSync(options.checkout ?? checkoutTar))
      } else if (req.method === "PUT" && path === "/run/zoekt.tar") {
        void (options.zoektPut?.() ?? Promise.resolve(undefined)).then(
          (status) => {
            if (status) {
              res.statusCode = status
              res.end()
              return
            }
            objects.set(path, body)
            res.end()
          },
        )
      } else if (req.method === "PUT" && path.startsWith("/run/")) {
        if (req.headers["if-none-match"] === "*" && objects.has(path)) {
          res.statusCode = 412
          res.end()
          return
        }
        objects.set(path, body)
        res.end()
      } else {
        res.statusCode = 404
        res.end()
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const signed = (key: string) => `${base}/run/${key}?X-Amz-Signature=abc`
  const config: Record<string, unknown> = {
    version: 1,
    runId,
    deadline: new Date(
      Date.now() + (options.deadlineMs ?? 15 * 60_000),
    ).toISOString(),
    tarball: { getUrl: signed("checkout.tar") },
    startMarker: { putUrl: signed("started") },
    outputs: {
      zoekt: { putUrl: signed("zoekt.tar") },
      shards: { putUrl: signed("shards.tar") },
      report: { putUrl: signed("report.json") },
    },
    zoekt,
  }
  return {
    base,
    runId,
    config,
    objects,
    requests,
    configUrl: signed("config.json"),
    stop: () =>
      new Promise<void>((done) => {
        server.close(() => done())
        server.closeAllConnections()
      }),
  }
}

/**
 * The env of the container: the ENV of the image, as the task gets it. With
 * `--init`, PID 1 is the init process that Docker started with that env.
 */
function containerEnv(): Record<string, string> {
  return Object.fromEntries(
    readFileSync("/proc/1/environ", "utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry) => [
        entry.slice(0, entry.indexOf("=")),
        entry.slice(entry.indexOf("=") + 1),
      ]),
  )
}

/** An object that the runner put in the bucket. */
function bucketObject(
  server: { objects: Map<string, Buffer> },
  path: string,
): Buffer {
  const body = server.objects.get(path)
  if (!body) throw new Error(`The runner put no ${path}`)
  return body
}

/** Starts the entry of the task with Bun, as `uid`, and gives its exit code. */
function runEntry(input: {
  configUrl: string
  /** An OTLP endpoint in the env of the runner, which it must not use. */
  otlpEndpoint?: string
  uid?: number
  workDir?: string
}): Promise<{ code: number | null; output: string }> {
  const child = spawn(
    "bun",
    [
      fileURLToPath(new URL("../../test/indexRunChild.ts", import.meta.url)),
      ...(input.workDir ? [input.workDir] : []),
    ],
    {
      cwd: "/",
      uid: input.uid ?? RUNNER_UID,
      gid: input.uid ?? RUNNER_UID,
      env: {
        ...containerEnv(),
        // The home of the image user has no folder.
        HOME: "/nonexistent",
        [INDEX_RUN_CONFIG_URL_ENV]: input.configUrl,
        ...(input.otlpEndpoint
          ? { OTEL_EXPORTER_OTLP_ENDPOINT: input.otlpEndpoint }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  let output = ""
  child.stdout.on("data", (data: Buffer) => (output += data.toString()))
  child.stderr.on("data", (data: Buffer) => (output += data.toString()))
  return new Promise((resolve) =>
    child.on("close", (code) => resolve({ code, output })),
  )
}

/**
 * The processes that run this command line (`/proc`). A zombie runs no code,
 * and it has no command line left.
 */
function processesRunning(command: string): number[] {
  const found: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8")
      if (cmdline.split("\0").join(" ").trim() === command)
        found.push(Number(entry))
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return found
}

/** The processes of this uid that run code: no zombie (`/proc`). */
function processesOfUid(uid: number): number[] {
  const found: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const status = readFileSync(`/proc/${entry}/status`, "utf8")
      if (
        /^Uid:\s+(\d+)/m.exec(status)?.[1] === String(uid) &&
        !/^State:\s+Z/m.test(status)
      )
        found.push(Number(entry))
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return found
}

/** The members of a tarball: their type letter and name (`tar -tv`). */
function tarMembers(tarball: string): { type: string; name: string }[] {
  const listing = spawnSync("tar", ["-tvf", tarball], { encoding: "utf8" })
  expect(listing.status).toBe(0)
  return listing.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => ({
      type: line[0] as string,
      name: line.split(/\s+/).at(-1) as string,
    }))
}

/**
 * The headers of a tarball, as the strict reader of the broker checks them:
 * POSIX ustar magic and version, a correct checksum, an empty prefix, type
 * '0', and only zero bytes after the last member.
 */
function ustarHeaders(tarball: Buffer) {
  const headers: { name: string; ok: boolean }[] = []
  let offset = 0
  for (;;) {
    const header = tarball.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const field = (start: number, end: number) =>
      header
        .subarray(start, end)
        .toString("latin1")
        .replace(/[\0 ]+$/, "")
    let sum = 8 * 32
    for (const [index, byte] of header.entries())
      if (index < 148 || index >= 156) sum += byte
    headers.push({
      name: field(0, 100),
      ok:
        header.subarray(257, 263).toString("latin1") === "ustar\0" &&
        header.subarray(263, 265).toString("latin1") === "00" &&
        Number.parseInt(field(148, 156), 8) === sum &&
        field(345, 500) === "" &&
        header[156] === 0x30,
    })
    const size = Number.parseInt(field(124, 136), 8)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  const rest = tarball.subarray(offset)
  return {
    headers,
    zeroBlocks: rest.length / 512,
    zeroEnd: rest.every((byte) => byte === 0),
  }
}

function documentsOf(shard: Buffer) {
  return (
    (decodeScipIndex(shard).documents ?? []) as {
      relativePath: string
      symbols?: unknown[]
      occurrences?: unknown[]
    }[]
  )
    .map((document) => ({
      path: document.relativePath,
      symbols: document.symbols?.length ?? 0,
      occurrences: document.occurrences?.length ?? 0,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
}

/**
 * The tarball of a Gradle project whose wrapper is `gradlewLines`: scip-java
 * runs the wrapper as a job of the run.
 */
function gradleCheckout(name: string, gradlewLines: string[]): string {
  const dir = join(scratch, name)
  mkdirSync(join(dir, "src", "main", "java"), { recursive: true })
  writeFileSync(join(dir, "settings.gradle"), "rootProject.name = 'p'\n")
  writeFileSync(join(dir, "build.gradle"), "apply plugin: 'java'\n")
  writeFileSync(join(dir, "src", "main", "java", "A.java"), "class A {}\n")
  writeFileSync(
    join(dir, "gradlew"),
    ["#!/bin/sh", ...gradlewLines, ""].join("\n"),
    { mode: 0o755 },
  )
  const tarball = join(scratch, `${name}.tar`)
  expect(spawnSync("tar", ["-cf", tarball, "-C", dir, "."]).status).toBe(0)
  return tarball
}

describe("the runner of an index run", () => {
  it(
    "indexes the checkout as a non-root user, with the output of today's path",
    { timeout: 600_000 },
    async () => {
      const server = await startServer()
      try {
        const run = await runEntry({
          configUrl: server.configUrl,
          otlpEndpoint: server.base,
          workDir: runWork,
        })
        expect(run.output).not.toContain("X-Amz-Signature")
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.ok)

        // The first request after the config: the conditional PUT of the
        // start marker. No request carries a trace context.
        const runRequests = server.requests.filter(({ path }) =>
          path.startsWith("/run/"),
        )
        expect(
          runRequests.map(({ method, path }) => `${method} ${path}`),
        ).toEqual([
          "GET /run/config.json",
          "PUT /run/started",
          "GET /run/checkout.tar",
          "PUT /run/zoekt.tar",
          "PUT /run/shards.tar",
          "PUT /run/report.json",
        ])
        expect(runRequests[1]?.headers["if-none-match"]).toBe("*")
        // The shards of zoekt-index go through their single-use URL.
        expect(runRequests[3]?.headers["if-none-match"]).toBe("*")
        for (const { headers } of server.requests)
          expect(headers.traceparent).toBeUndefined()

        const report = indexRunReportSchema.parse(
          JSON.parse(bucketObject(server, "/run/report.json").toString()),
        )
        expect(report.runId).toBe(server.runId)
        expect(
          report.indexers.map(({ indexer, outcome, skipReason }) => ({
            indexer,
            outcome,
            ...(skipReason ? { skipReason } : {}),
          })),
        ).toEqual([
          { indexer: "zoekt", outcome: "indexed" },
          { indexer: "go", outcome: "indexed" },
          { indexer: "typescript", outcome: "indexed" },
          { indexer: "python", outcome: "indexed" },
          { indexer: "java", outcome: "skipped", skipReason: "build_failed" },
          { indexer: "rust", outcome: "indexed" },
          { indexer: "clang", outcome: "indexed" },
          { indexer: "ruby", outcome: "indexed" },
          {
            indexer: "dotnet",
            outcome: "skipped",
            skipReason: "sandbox_unsupported",
          },
          { indexer: "dart", outcome: "indexed" },
          {
            indexer: "php",
            outcome: "skipped",
            skipReason: "no_vendor_directory",
          },
          { indexer: "debian", outcome: "indexed" },
        ])

        // The two tarballs: regular files with the names of the contract.
        const out = await mkdtemp(join(tmpdir(), "index-run-out-"))
        try {
          const members: { type: string; name: string }[] = []
          for (const object of ["shards.tar", "zoekt.tar"]) {
            const tarball = join(out, object)
            await writeFile(tarball, bucketObject(server, `/run/${object}`))
            const ustar = ustarHeaders(bucketObject(server, `/run/${object}`))
            expect(ustar.headers.every(({ ok }) => ok)).toBe(true)
            expect(ustar.zeroBlocks).toBeGreaterThanOrEqual(2)
            expect(ustar.zeroEnd).toBe(true)
            members.push(...tarMembers(tarball))
            expect(spawnSync("tar", ["-xf", tarball, "-C", out]).status).toBe(0)
          }
          expect(members.map(({ type }) => type)).toEqual(
            members.map(() => "-"),
          )
          expect(members.map(({ name }) => name)).toEqual([
            "scip/go.scip",
            "scip/typescript.scip",
            "scip/python.scip",
            "scip/rust.scip",
            "scip/clang.scip",
            "scip/ruby.scip",
            "scip/dart.scip",
            "scip/debian.scip",
            "zoekt/0.zoekt",
          ])
          for (const { name } of members)
            expect(shardTarballEntry.parse(name)).not.toBeNull()

          // The Zoekt shard names the repository of the config: the check
          // of the broker passes after the rename to the real name.
          const zoektDir = join(out, "zoekt")
          await rename(
            join(zoektDir, "0.zoekt"),
            join(zoektDir, `${encodeURIComponent(zoekt.name)}_v16.00000.zoekt`),
          )
          await expect(
            checkStagedShards(zoektDir, {
              zoektRepoId: zoekt.repoId,
              zoektName: zoekt.name,
            }),
          ).resolves.toBeUndefined()

          // Today's path on the same checkout: the same documents, symbols
          // and occurrences in each SCIP shard, the same skip reasons, and
          // as many Zoekt shards from today's zoekt-index command.
          const repo = { orgId: "org_runnertest", repoId: "repo_today" }
          const checkoutPath = repoCheckoutPath(repo.orgId, repo.repoId)
          mkdirSync(checkoutPath, { recursive: true })
          expect(
            spawnSync("tar", ["-xf", checkoutTar, "-C", checkoutPath]).status,
          ).toBe(0)
          await writeCompilationDatabase(checkoutPath, clangCommands)
          const languages = await detectLanguages(checkoutPath)
          expect(["zoekt", ...languages]).toEqual(
            report.indexers.map(({ indexer }) => indexer),
          )
          for (const indexerId of languages) {
            const shardPath = scipLangShardPath(
              repo.orgId,
              repo.repoId,
              indexerId,
            )
            const record: ScipRunRecord = {}
            const today = await withScipRunRecord(record, () =>
              runScipIndexer({
                ...repo,
                indexerId,
                checkoutPath,
                shardPath,
              }),
            )
            const entry = report.indexers.find((e) => e.indexer === indexerId)
            expect(today.skipped, indexerId).toBe(entry?.skipReason)
            // The same issue and skip counts as codes: the broker gives the
            // text of the repository status from them.
            expect(entry?.issue, indexerId).toEqual(record.issue)
            expect(entry?.skips, indexerId).toEqual(record.skips)
            // The text from the codes is today's text with no root name.
            expect(
              entry?.issue && scipIssueText(indexerId, entry.issue),
              indexerId,
            ).toBe(
              today.issue?.replace(
                / could not be indexed \([^)]*\)/,
                " could not be indexed",
              ),
            )
            if (entry?.outcome !== "indexed") continue
            expect(
              documentsOf(
                await readFile(join(out, shardTarballEntry.scip(indexerId))),
              ),
              indexerId,
            ).toEqual(documentsOf(await readFile(shardPath)))
          }
          const todayZoekt = join(out, "zoekt-today")
          mkdirSync(todayZoekt)
          const meta = join(out, "zoekt-today.meta.json")
          await writeFile(
            meta,
            JSON.stringify({ ID: zoekt.repoId, Name: zoekt.name }),
          )
          expect(
            spawnSync(
              zoektIndexArgv(todayZoekt, meta)[0] as string,
              zoektIndexArgv(todayZoekt, meta).slice(1),
              {
                cwd: checkoutPath,
              },
            ).status,
          ).toBe(0)
          expect(readdirSync(todayZoekt).length).toBe(
            members.filter(({ name }) => name.startsWith("zoekt/")).length,
          )
        } finally {
          await rm(out, { recursive: true, force: true })
        }

        // The runner sends nothing but the requests of its presigned URLs:
        // no telemetry (the broker reports the run from its report), also
        // with an OTLP endpoint in its env.
        expect(
          server.requests.map(({ method, path }) => `${method} ${path}`),
        ).toEqual(runRequests.map(({ method, path }) => `${method} ${path}`))
      } finally {
        await server.stop()
      }
    },
  )

  it(
    "exits with startMarkerTaken at once when the start marker is there",
    { timeout: 120_000 },
    async () => {
      const server = await startServer({ markerThere: true })
      try {
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(
          INDEX_SANDBOX_EXIT_CODE.startMarkerTaken,
        )
        expect(
          server.requests.map(({ method, path }) => `${method} ${path}`),
        ).toEqual(["GET /run/config.json", "PUT /run/started"])
      } finally {
        await server.stop()
      }
    },
  )

  it(
    "exits with configMissing, before the start marker, when the config GET fails",
    { timeout: 120_000 },
    async () => {
      for (const configStatus of [403, 404]) {
        const server = await startServer({ configStatus })
        try {
          const run = await runEntry({ configUrl: server.configUrl })
          expect(run.code, run.output).toBe(
            INDEX_SANDBOX_EXIT_CODE.configMissing,
          )
          expect(
            server.requests.map(({ method, path }) => `${method} ${path}`),
          ).toEqual(["GET /run/config.json"])
        } finally {
          await server.stop()
        }
      }
    },
  )

  it(
    "fails before the start marker when the config is not valid",
    { timeout: 120_000 },
    async () => {
      const server = await startServer()
      try {
        server.config.traceparent =
          "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.configMissing)
        expect(
          server.requests.map(({ method, path }) => `${method} ${path}`),
        ).toEqual(["GET /run/config.json"])
      } finally {
        await server.stop()
      }
    },
  )

  it(
    "fails before the start marker when the config response does not end",
    { timeout: 120_000 },
    async () => {
      const server = await startServer({ configStalls: true })
      try {
        const started = Date.now()
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.configMissing)
        expect(Date.now() - started).toBeLessThan(60_000)
        expect(
          server.requests.map(({ method, path }) => `${method} ${path}`),
        ).toEqual(["GET /run/config.json"])
      } finally {
        await server.stop()
      }
    },
  )

  it(
    "starts no job in the last 60 s before the deadline, and still uploads empty tarballs and the report",
    { timeout: 120_000 },
    async () => {
      const empty = join(scratch, "empty.tar")
      mkdirSync(join(scratch, "empty"))
      expect(
        spawnSync("tar", ["-cf", empty, "-C", join(scratch, "empty"), "."])
          .status,
      ).toBe(0)
      // The jobs of the run end 60 s before the deadline: none starts.
      const server = await startServer({ checkout: empty, deadlineMs: 50_000 })
      try {
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.ok)
        const report = indexRunReportSchema.parse(
          JSON.parse(bucketObject(server, "/run/report.json").toString()),
        )
        expect(
          report.indexers.map(({ indexer, outcome, skipReason }) => ({
            indexer,
            outcome,
            skipReason,
          })),
        ).toEqual([
          { indexer: "zoekt", outcome: "skipped", skipReason: "timeout" },
        ])
        // With no shards, an empty Zoekt tarball uses up its single-use URL.
        for (const object of ["/run/zoekt.tar", "/run/shards.tar"])
          expect(ustarHeaders(bucketObject(server, object)), object).toEqual({
            headers: [],
            zeroBlocks: 20,
            zeroEnd: true,
          })
      } finally {
        await server.stop()
      }
    },
  )

  it(
    "ends each process of a job before the next job and the packaging, and no process of another uid",
    { timeout: 300_000 },
    async () => {
      // The Gradle wrapper of the checkout, which scip-java runs, leaves two
      // processes: one in the group of the job, and a watcher that leaves
      // the group (setsid). While it runs, the watcher writes "alive" to the
      // probe file, and "package" when it sees the staging folder of the
      // packaging in the work folder of the run. Neither process holds an
      // output of the job.
      const probe = `/tmp/index-run-probe-${randomBytes(8).toString("hex")}`
      const tarball = gradleCheckout("orphans", [
        // The work folder: the checkout is <work>/repo-cache/<scope>/checkouts/<name>.
        'W=$(cd "$(dirname "$0")/../../../.." && pwd)',
        // A job of the run cannot gain privileges (a setuid binary).
        `sed -n 's/^NoNewPrivs:[[:space:]]*/NoNewPrivs=/p' /proc/self/status >> ${probe}`,
        "sleep 900 > /dev/null 2>&1 &",
        `setsid sh -c 'while :; do echo alive >> ${probe}; [ -e "$0/out" ] && echo package >> ${probe}; sleep 0.02; done' "$W" > /dev/null 2>&1 &`,
        // The watcher writes once before the job ends.
        `until grep -q alive ${probe}; do sleep 0.02; done`,
        "exit 1",
      ])
      // A process of another uid: the runner must not reach it.
      const other = spawn("sleep", ["902"], { uid: 10002, gid: 10002 })

      const server = await startServer({ checkout: tarball })
      try {
        const started = Date.now()
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.ok)
        // The deadline is 15 min away: the run does not wait for it.
        expect(Date.now() - started).toBeLessThan(60_000)
        const report = indexRunReportSchema.parse(
          JSON.parse(bucketObject(server, "/run/report.json").toString()),
        )
        expect(report.indexers.map(({ indexer }) => indexer)).toEqual([
          "zoekt",
          "java",
        ])
        // The watcher ran, and it ended before the packaging. No process of the jobs runs after the run (a zombie
        // that no init reaps runs no code).
        const seen = new Set(readFileSync(probe, "utf8").split("\n"))
        expect([...seen].filter(Boolean).sort()).toEqual([
          "NoNewPrivs=1",
          "alive",
        ])
        expect(processesRunning("sleep 900")).toEqual([])
        expect(processesOfUid(RUNNER_UID)).toEqual([])
        // The process of another uid still runs.
        expect(processesRunning("sleep 902")).toEqual([other.pid])
      } finally {
        await server.stop()
        // A run that failed can leave processes of the runner user.
        spawnSync("kill", ["-9", "-1"], { uid: RUNNER_UID, gid: RUNNER_UID })
        spawnSync("rm", ["-f", probe], { uid: RUNNER_UID, gid: RUNNER_UID })
        spawnSync("kill", ["-9", String(other.pid)], { uid: 10002, gid: 10002 })
      }
    },
  )

  it(
    "puts the shards of zoekt-index before any job starts, and a failed or taken PUT of them ends the run with no job",
    { timeout: 300_000 },
    async () => {
      // The Gradle wrapper, which scip-java runs, marks the start of the job.
      const probe = `/tmp/index-run-order-${randomBytes(8).toString("hex")}`
      const tarball = gradleCheckout("order", [
        `echo job >> ${probe}`,
        "exit 1",
      ])
      try {
        // The PUT of the Zoekt object waits 2 s before its answer: no job
        // starts before the answer.
        let jobBeforeAnswer: boolean | undefined
        const server = await startServer({
          checkout: tarball,
          zoektPut: async () => {
            await new Promise((resolve) => setTimeout(resolve, 2_000))
            jobBeforeAnswer = existsSync(probe)
            return undefined
          },
        })
        try {
          const run = await runEntry({ configUrl: server.configUrl })
          expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.ok)
          expect(jobBeforeAnswer).toBe(false)
          expect(readFileSync(probe, "utf8")).toBe("job\n")
        } finally {
          await server.stop()
        }
        spawnSync("rm", ["-f", probe], { uid: RUNNER_UID, gid: RUNNER_UID })

        // A failed PUT ends the run with exit code 1. A Zoekt object that is
        // already there (412) means that another party read the config: the
        // exit code of a taken start marker, so the broker raises the alarm.
        // No job and no other upload follows.
        for (const [status, code] of [
          [500, 1],
          [412, INDEX_SANDBOX_EXIT_CODE.startMarkerTaken],
        ] as const) {
          const failed = await startServer({
            checkout: tarball,
            zoektPut: async () => status,
          })
          try {
            const run = await runEntry({ configUrl: failed.configUrl })
            expect(run.code, run.output).toBe(code)
            expect(existsSync(probe), String(status)).toBe(false)
            expect(
              failed.requests
                .filter(({ method }) => method === "PUT")
                .map(({ path }) => path),
            ).toEqual(["/run/started", "/run/zoekt.tar"])
          } finally {
            await failed.stop()
          }
        }
      } finally {
        spawnSync("kill", ["-9", "-1"], { uid: RUNNER_UID, gid: RUNNER_UID })
        spawnSync("rm", ["-f", probe], { uid: RUNNER_UID, gid: RUNNER_UID })
      }
    },
  )

  it("does not run as root", { timeout: 120_000 }, async () => {
    const server = await startServer()
    try {
      const run = await runEntry({ configUrl: server.configUrl, uid: 0 })
      expect(run.code, run.output).toBe(1)
      expect(server.requests).toEqual([])
    } finally {
      await server.stop()
    }
  })

  it(
    "hides the env, the memory and the config URL of the runner from a job of the run, and refuses a trace of it",
    { timeout: 300_000 },
    async () => {
      // A job of the real runner (the Gradle wrapper of the checkout, which
      // scip-java runs) looks for the runner among its parents. Then it reads
      // the /proc files of the runner, and traces it. It does the same to a
      // process of its own that is dumpable, the control: the probe can read
      // and trace a process of the same uid that permits it. The environ of
      // the runner still holds the config URL of its start. The kernel checks
      // `environ` in read mode, where only "not dumpable" refuses a process
      // of the same uid. It checks `mem` and a trace in attach mode, where
      // Yama (if the kernel has it on) also refuses a process that is not a
      // child: the runner is always a parent of a job.
      const probe = `/tmp/index-run-probe-${randomBytes(8).toString("hex")}`
      const bun = spawnSync("sh", ["-c", "command -v bun"], {
        encoding: "utf8",
      }).stdout.trim()
      const trace = [
        'import { dlopen, FFIType } from "bun:ffi"',
        'const libc = dlopen("libc.so.6", { ptrace: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i64 } })',
        // The control is a child of the tracer.
        'const child = process.env.TRACE === "child" ? Bun.spawn(["sleep", "30"]) : undefined',
        "const pid = child ? child.pid : Number(process.env.TRACE)",
        // PTRACE_ATTACH: 0 when the kernel permits the trace.
        "const attached = Number(libc.symbols.ptrace(16, pid, null, null)) === 0",
        "child?.kill(9)",
        "process.exit(attached ? 0 : 1)",
      ].join("; ")
      const tarball = gradleCheckout("proc-probe", [
        `P=${probe}`,
        // The runner: the first parent whose command line names its entry.
        "pid=$$; R=",
        'while [ "$pid" -gt 1 ]; do',
        '  if tr "\\0" " " < /proc/$pid/cmdline | grep -q indexRunChild.ts; then R=$pid; break; fi',
        "  pid=$(awk '/^PPid:/ { print $2 }' /proc/$pid/status)",
        "done",
        'if [ -n "$R" ]; then echo runner=found >> $P; else echo runner=none >> $P; fi',
        'printf "cmdline=%s\\n" "$(tr "\\0" " " < /proc/$R/cmdline)" >> $P',
        "probe() {",
        '  if head -c 1 /proc/$2/environ > /dev/null 2>&1; then echo "$1 environ=read"; else echo "$1 environ=refused"; fi',
        // The shell opens the file itself (a builtin, no fork): the
        // control is its child.
        '  if true 3< /proc/$2/mem 2> /dev/null; then echo "$1 mem=open"; else echo "$1 mem=refused"; fi',
        `  if TRACE=$3 ${bun} -e '${trace}' 2> /dev/null; then echo "$1 ptrace=attached"; else echo "$1 ptrace=refused"; fi`,
        "}",
        "sleep 30 & C=$!",
        "probe runner $R $R >> $P",
        "probe control $C child >> $P",
        "kill $C",
        "exit 1",
      ])

      const server = await startServer({ checkout: tarball })
      try {
        const run = await runEntry({ configUrl: server.configUrl })
        expect(run.code, run.output).toBe(INDEX_SANDBOX_EXIT_CODE.ok)
        const seen = readFileSync(probe, "utf8").trim().split("\n")
        const cmdline = seen.find((line) => line.startsWith("cmdline="))
        // The command line of a process is open to each process (the
        // kernel): the runner's holds no URL.
        expect(cmdline).toMatch(/indexRunChild\.ts/)
        expect(cmdline).not.toMatch(/https?:|X-Amz|config\.json/)
        expect(seen.filter((line) => line !== cmdline)).toEqual([
          "runner=found",
          "runner environ=refused",
          "runner mem=refused",
          "runner ptrace=refused",
          "control environ=read",
          "control mem=open",
          "control ptrace=attached",
        ])
      } finally {
        await server.stop()
        spawnSync("kill", ["-9", "-1"], { uid: RUNNER_UID, gid: RUNNER_UID })
        spawnSync("rm", ["-f", probe], { uid: RUNNER_UID, gid: RUNNER_UID })
      }
    },
  )
})
