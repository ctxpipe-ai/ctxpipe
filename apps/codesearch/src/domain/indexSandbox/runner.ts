/**
 * The runner of an index run in its isolated sandbox (ADR-081, decision 2):
 * one index run of one repository at one commit, in an ECS task of its own.
 *
 * 1. It reads the config object from the presigned GET URL in its env, and
 *    puts the start marker with `If-None-Match: *`. When the marker is
 *    already there (HTTP 412), another party read the config first, and the
 *    runner exits at once with `startMarkerTaken`. When it does not get a
 *    valid config, it exits with `configMissing`.
 * 2. It gets the checkout tarball and runs `zoekt-index` first, before any
 *    job that can run repository code, so that the shards are the output of
 *    `zoekt-index` alone. It puts them through their single-use PUT URL
 *    (`If-None-Match: *`): a later PUT gives 412. When `zoekt-index` gives
 *    no shards, it puts an empty tarball, which uses up the URL too. When
 *    the PUT fails, the run fails, and no job runs. When the object is
 *    already there (412), it exits with `startMarkerTaken`.
 * 3. It detects the languages and runs each SCIP indexer with today's
 *    offline settings and limits. The jobs end before the deadline of the
 *    run, so that the uploads fit.
 * 4. It puts the SCIP tarball and the run report through the presigned PUT
 *    URLs.
 *
 * The runner reads only the config object, the tarball and its own work
 * folder, and it writes only through the PUT URLs. It holds no git command:
 * git stays in the broker. It never logs a URL of the config, and it writes
 * no runner file into the checkout. Its process is not dumpable, so a job
 * cannot read its env or its memory.
 *
 * It sends no telemetry: the only connections of the run are the presigned
 * URLs. The run report carries the outcome and the time of each step, and
 * the broker reports the run from it, as on each runtime. Its logs go to
 * stdout only.
 */
import { createWriteStream, openAsBlob } from "node:fs"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as WebReadableStream } from "node:stream/web"

import { initLogger } from "evlog"

import { codesearchLogRedact, log } from "../../observability/logger.js"
import { runBrokerCommand } from "../../utils/brokerSpawn.js"
import { childArgv } from "../indexing/childArgv.js"
import { detectLanguages } from "../indexing/detectLanguages.js"
import { indexerChildEnv } from "../indexing/indexerChildEnv.js"
import {
  runScipIndexer,
  scipFailureOf,
  type ScipRunRecord,
  withScipRunRecord,
} from "../indexing/scipIndexers.js"
import {
  openJobOutputFile,
  repoCheckoutPath,
  scipLangShardPath,
} from "../repositories/paths.js"
import {
  startSandboxJob,
  useSandboxRunner,
} from "../sandbox/checkoutSandbox.js"
import { isZoektShardBasenameForName } from "../zoekt/shardPrefix.js"
import { zoektIndexArgv } from "../zoekt/zoektIndex.js"
import {
  INDEX_RUN_CONFIG_MAX_BYTES,
  INDEX_RUN_CONFIG_URL_ENV,
  INDEX_RUN_REPORT_MAX_BYTES,
  INDEX_RUN_REPORT_MAX_SKIPS,
  INDEX_SANDBOX_EXIT_CODE,
  type IndexRunConfig,
  indexRunConfigSchema,
  type IndexRunReport,
  indexRunReportSchema,
  shardTarballEntry,
  skipsWithin,
} from "./contract.js"
import { restrictRunnerProcess } from "./notDumpable.js"
import { runTaskJob } from "./taskJobs.js"

/**
 * The repository of the run inside the VM: the folder names of the checkout
 * and its caches. They hold no id of the real repository.
 */
const RUN_REPOSITORY = { orgId: "org_indexrun", repoId: "repo_indexrun" }

/**
 * The entry of the task (`main.ts`): runs the index run of the config in
 * `INDEX_RUN_CONFIG_URL`, and exits with the code of the contract. The
 * config schema is the production one; only a test passes another one.
 */
export async function runIndexSandbox(input: {
  workDir: string
  configSchema?: typeof indexRunConfigSchema
}): Promise<number> {
  const startMs = performance.now()
  initLogger({
    env: { service: "codesearch-index-runner" },
    pretty: false,
    redact: codesearchLogRedact,
  })
  if (process.getuid?.() === 0) {
    log.error({
      step: "codesearch.index_run.root_refused",
      message: "The runner of an index run does not run as root",
    })
    return 1
  }
  // Before any job starts: no job reads the env or the memory of the runner,
  // and no job gains a privilege.
  restrictRunnerProcess()
  const configUrl = process.env[INDEX_RUN_CONFIG_URL_ENV] ?? ""
  // No child of the runner inherits the config URL.
  delete process.env[INDEX_RUN_CONFIG_URL_ENV]
  let config: IndexRunConfig
  try {
    config = await readConfig(
      configUrl,
      input.configSchema ?? indexRunConfigSchema,
    )
  } catch (error) {
    log.error({
      step: "codesearch.index_run.config_failed",
      error: errorMessage(error),
    })
    return INDEX_SANDBOX_EXIT_CODE.configMissing
  }
  const deadlineMs = Date.parse(config.deadline)
  // At the deadline, the broker stops the task; the runner ends first.
  // A timer delay above 2^31 - 1 ms fires at once, so the delay is capped.
  const hardStop = setTimeout(
    () => process.exit(1),
    Math.min(deadlineMs - Date.now(), 2 ** 31 - 1),
  )
  hardStop.unref()
  // The jobs end 60 s before the deadline, so that the uploads fit.
  const jobsEndMs = deadlineMs - 60_000
  useSandboxRunner((job) => runTaskJob(job, jobsEndMs))
  try {
    return await runIndexRun({ config, workDir: input.workDir, startMs })
  } catch (error) {
    log.error({
      step: "codesearch.index_run.failed",
      error: errorMessage(error),
    })
    return 1
  } finally {
    clearTimeout(hardStop)
  }
}

/** Reads the config object with a size limit and the strict schema. */
async function readConfig(
  url: string,
  schema: typeof indexRunConfigSchema,
): Promise<IndexRunConfig> {
  if (url === "") throw new Error(`${INDEX_RUN_CONFIG_URL_ENV} is not set`)
  // The deadline of the run is in the config: until then, one time limit
  // holds the request and the whole body read.
  const response = await request("config GET", url, {
    method: "GET",
    signal: AbortSignal.timeout(30_000),
  })
  // Read at most the limit: a larger body stops the read.
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length
    if (bytes > INDEX_RUN_CONFIG_MAX_BYTES) {
      await response.body?.cancel()
      throw new Error("The config object is too large")
    }
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  let json: unknown
  try {
    json = JSON.parse(body.toString("utf8"))
  } catch {
    // The parse error can quote the text, which holds presigned URLs.
    throw new Error("The config object is not JSON")
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new Error("The config object is not valid")
  return parsed.data
}

async function runIndexRun(input: {
  config: IndexRunConfig
  workDir: string
  startMs: number
}): Promise<number> {
  const { config, workDir } = input
  const marker = await request(
    "start marker PUT",
    config.startMarker.putUrl,
    {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: new Uint8Array(),
    },
    [412],
  )
  await marker.body?.cancel()
  if (marker.status === 412) {
    log.error({
      step: "codesearch.index_run.start_marker_taken",
      message: "The start marker was there: no indexer runs",
    })
    return INDEX_SANDBOX_EXIT_CODE.startMarkerTaken
  }

  const tarball = join(workDir, "checkout.tar")
  const download = await request("tarball GET", config.tarball.getUrl, {
    method: "GET",
  })
  if (!download.body) throw new Error("The tarball GET gave no body")
  await pipeline(
    Readable.fromWeb(download.body as unknown as WebReadableStream),
    createWriteStream(tarball, { flags: "wx" }),
  )
  const checkoutPath = repoCheckoutPath(
    RUN_REPOSITORY.orgId,
    RUN_REPOSITORY.repoId,
  )
  await mkdir(checkoutPath, { recursive: true })
  await runBrokerCommand(
    ["tar", "-xf", tarball, "--no-same-owner"],
    checkoutPath,
  )
  await rm(tarball)

  // zoekt-index runs on the checkout before any job of the repository, so
  // its shards are not output of repository code (ADR-081).
  const zoektStarted = performance.now()
  const zoekt = await runZoekt({ config, workDir, checkoutPath })
  const entries: IndexRunReport["indexers"] = [
    {
      indexer: "zoekt",
      outcome: zoekt.outcome,
      ...(zoekt.outcome === "skipped"
        ? { skipReason: "timeout" as const }
        : {}),
      durationMs: elapsedMs(zoektStarted),
    },
  ]
  // With no shards, an empty tarball uses up the single-use URL, and the
  // SCIP jobs still run: a Zoekt failure does not stop the SCIP phases.
  const zoektTarball = join(workDir, "zoekt.tar")
  await writeShardTarball(
    zoekt.outcome === "indexed" ? zoekt.members : [],
    join(workDir, "zoekt-out"),
    zoektTarball,
  )
  // A failed PUT throws, and the run ends with no job.
  const zoektPut = await request(
    "zoekt PUT",
    config.outputs.zoekt.putUrl,
    {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: await openAsBlob(zoektTarball),
    },
    [412],
  )
  await zoektPut.body?.cancel()
  // Another party wrote the Zoekt object first, so it read the config: the
  // broker raises the alarm of a taken start marker.
  if (zoektPut.status === 412) {
    log.error({
      step: "codesearch.index_run.zoekt_object_taken",
      message: "The Zoekt object was there: no job runs",
    })
    return INDEX_SANDBOX_EXIT_CODE.startMarkerTaken
  }
  // The runner needs the URL no more; a later PUT gives 412 in any case.
  config.outputs.zoekt.putUrl = ""

  const languages = await detectLanguages(checkoutPath)
  // The report counts at most INDEX_RUN_REPORT_MAX_SKIPS skips: the broker
  // logs one event for each.
  let skipsLeft = INDEX_RUN_REPORT_MAX_SKIPS
  const members: { name: string; path: string }[] = []
  for (const indexer of languages) {
    const shardPath = scipLangShardPath(
      RUN_REPOSITORY.orgId,
      RUN_REPOSITORY.repoId,
      indexer,
    )
    const started = performance.now()
    // The issue and the skips of the run, as codes and counts: the report
    // carries no text of the run (contract.ts).
    const record: ScipRunRecord = {}
    const outcome = await (async () => {
      try {
        const result = await withScipRunRecord(record, () =>
          runScipIndexer({
            ...RUN_REPOSITORY,
            indexerId: indexer,
            checkoutPath,
            shardPath,
          }),
        )
        const issue = record.issue ? { issue: record.issue } : {}
        if (result.skipped)
          return {
            outcome: "skipped" as const,
            skipReason: result.skipped,
            ...issue,
          }
        members.push({ name: shardTarballEntry.scip(indexer), path: shardPath })
        return { outcome: "indexed" as const, ...issue }
      } catch (error) {
        log.warn({
          step: "codesearch.index_run.indexer_failed",
          indexer,
          error: errorMessage(error),
        })
        return { outcome: "failed" as const, failure: scipFailureOf(error) }
      }
    })()
    const { skips, kept, cut } = skipsWithin(record.skips ?? {}, skipsLeft)
    skipsLeft -= kept
    if (cut > 0)
      log.warn({ step: "codesearch.index_run.skips_cut", indexer, cut })
    entries.push({
      indexer,
      ...outcome,
      ...(skips ? { skips } : {}),
      durationMs: elapsedMs(started),
    })
  }

  const report = indexRunReportSchema.parse({
    version: 1,
    runId: config.runId,
    indexers: entries,
    totalMs: elapsedMs(input.startMs),
  } satisfies IndexRunReport)
  const reportBody = new TextEncoder().encode(JSON.stringify(report))
  if (reportBody.length > INDEX_RUN_REPORT_MAX_BYTES)
    throw new Error("The run report is larger than the broker reads")
  const shardTarball = join(workDir, "shards.tar")
  await writeShardTarball(members, join(workDir, "out"), shardTarball)
  await request("shards PUT", config.outputs.shards.putUrl, {
    method: "PUT",
    body: await openAsBlob(shardTarball),
  })
  await request("report PUT", config.outputs.report.putUrl, {
    method: "PUT",
    body: reportBody,
  })
  log.info({ step: "codesearch.index_run.done", ...report })
  return INDEX_SANDBOX_EXIT_CODE.ok
}

/**
 * `zoekt-index` of the checkout, with the Zoekt identity of the config, no
 * URL and no commit. Its shards are the members `zoekt/<n>.zoekt`, in the
 * order of their names. Any other output file fails the step.
 */
async function runZoekt(input: {
  config: IndexRunConfig
  workDir: string
  checkoutPath: string
}): Promise<{
  outcome: "indexed" | "skipped" | "failed"
  members: { name: string; path: string }[]
}> {
  const outDir = join(input.workDir, "zoekt")
  const metaPath = join(input.workDir, "zoekt.meta.json")
  await mkdir(outDir)
  await writeFile(
    metaPath,
    JSON.stringify({
      ID: input.config.zoekt.repoId,
      Name: input.config.zoekt.name,
      URL: "",
      Source: "",
      Branches: [{ Name: "HEAD", Version: "" }],
    }),
  )
  // The fields of the checkout sandbox (`orgId`, `scopeGid`, `read`,
  // `write`) have no effect on the start path of the runner: the VM of the
  // task is the boundary.
  const result = await startSandboxJob({
    kind: "zoekt",
    orgId: RUN_REPOSITORY.orgId,
    scopeGid: undefined,
    read: [input.checkoutPath, metaPath],
    write: [outDir],
    argv: childArgv(zoektIndexArgv(outDir, metaPath), {
      ...RUN_REPOSITORY,
      cwd: input.checkoutPath,
    }),
    cwd: input.checkoutPath,
    env: indexerChildEnv(),
  })
  if (result.timedOut) return { outcome: "skipped", members: [] }
  const names = (await readdir(outDir)).sort()
  if (
    result.exitCode !== 0 ||
    names.length === 0 ||
    names.length > 1000 ||
    names.some(
      (name) =>
        !name.endsWith(".zoekt") ||
        !isZoektShardBasenameForName(name, input.config.zoekt.name),
    )
  ) {
    log.warn({
      step: "codesearch.index_run.zoekt_failed",
      exitCode: result.exitCode,
      files: names.length,
      error: result.stderr.slice(-2_000),
    })
    return { outcome: "failed", members: [] }
  }
  return {
    outcome: "indexed",
    members: names.map((name, n) => ({
      name: shardTarballEntry.zoekt(n),
      path: join(outDir, name),
    })),
  }
}

/**
 * The shard tarball: plain ustar with only the regular files of `members`
 * under their member names. Each file is copied from one descriptor of a
 * regular file with one link (a job could leave a link at a shard path).
 */
async function writeShardTarball(
  members: readonly { name: string; path: string }[],
  stagingDir: string,
  tarball: string,
): Promise<void> {
  // A run with no member (each step skipped or failed) still gives an empty
  // tarball, so that the report goes up.
  await mkdir(stagingDir, { recursive: true })
  for (const member of members) {
    const target = join(stagingDir, member.name)
    await mkdir(join(target, ".."), { recursive: true })
    const source = await openJobOutputFile(member.path)
    try {
      await pipeline(
        source.createReadStream({ autoClose: false }),
        createWriteStream(target, { flags: "wx" }),
      )
    } finally {
      await source.close()
    }
  }
  const list = join(stagingDir, ".members")
  await writeFile(list, members.map(({ name }) => `${name}\n`).join(""))
  await runBrokerCommand(
    [
      "tar",
      "--format=ustar",
      "--no-recursion",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=u=rw,go=r",
      "--mtime=@0",
      "-cf",
      tarball,
      "-T",
      list,
    ],
    stagingDir,
  )
}

/**
 * A request to a presigned URL. The error names the request and the HTTP
 * status, never the URL. A status in `accepted` returns, as a 2xx does.
 */
async function request(
  what: string,
  url: string,
  init: RequestInit,
  accepted: readonly number[] = [],
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(url, { ...init, redirect: "error" })
  } catch (error) {
    throw new Error(
      `The ${what} failed (${error instanceof Error ? error.name : "error"})`,
    )
  }
  if (!response.ok && !accepted.includes(response.status)) {
    await response.body?.cancel()
    throw new Error(`The ${what} gave HTTP ${response.status}`)
  }
  return response
}

function elapsedMs(startMs: number): number {
  return Math.round(performance.now() - startMs)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
