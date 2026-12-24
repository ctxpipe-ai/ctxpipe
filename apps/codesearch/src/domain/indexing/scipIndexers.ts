import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { availableParallelism, constants } from "node:os"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path"

import { type Span, SpanStatusCode, trace } from "@opentelemetry/api"

import {
  INDEXER_CACHE_DIR,
  repositoryIndexerCacheDir,
  repositoryJobsDir,
} from "../../config/paths.js"
import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import {
  mergeScipShardFiles,
  prefixScipDocumentPaths,
  SCIP_LIMITS,
} from "../graph/scipProto.js"
import { withCheckoutLock } from "../repositories/checkoutLock.js"
import {
  findSymlinksOutsideCheckout,
  isCheckoutFile,
  openJobOutputFile,
  readContainedFile,
  readJobOutputFile,
  repoCheckoutsDir,
  replaceCheckoutFile,
} from "../repositories/paths.js"
import { prepareRepositoryScope } from "../repositories/scopeLayout.js"
import {
  startSandboxJob,
  type SandboxResult,
} from "../sandbox/checkoutSandbox.js"
import { moveOutputsBack, redirectOutputs } from "../sandbox/jobOutputs.js"
import {
  findDartPackages,
  findJavaRoots,
  writeDartPackageConfigs,
} from "./buildRoots.js"
import { getIndexerProcessConcurrency } from "./capacityEnv.js"
import { findCargoRoots } from "./cargoRoots.js"
import { childArgv } from "./childArgv.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { findGoRuns } from "./goModules.js"
import {
  boundIndexerCache,
  indexerCacheEnv,
  withIndexerJobDir,
} from "./indexerCache.js"
import { indexerChildEnv } from "./indexerChildEnv.js"
import { withScipIndexerSlot } from "./indexerProcessSemaphore.js"
import { withJobHeartbeat } from "./jobHeartbeat.js"
import {
  CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY,
  errorFromIndexerExit,
  isMemoryFitFailure,
} from "./memoryFitError.js"
import { preparePyreflyRun } from "./pyreflyRun.js"
import {
  prepareTypeScriptWorkspace,
  scanTypeScriptWorkspace,
} from "./typeScriptProjects.js"

/**
 * Python runs pyrefly with a run config (`runPythonIndexer`). C# skips in the
 * checkout sandbox (`runScipIndexer`).
 */
type NoDirectArgv = "python" | "dotnet"

/**
 * Direct upstream SCIP indexer CLIs. These commands run from the checkout root.
 *
 * - Go, Java and Ruby are the scip-code / Sourcegraph indexers. Clang and
 *   .NET skip in the checkout sandbox (`runScipIndexer`).
 * - TypeScript uses scip-tsrs (packages/scip-tsrs, ADR-077). A project with
 *   `.svelte` files uses scip-typescript (`indexTypeScriptProject`).
 * - Python uses `pyrefly check --report-scip`, with a run config that
 *   codesearch writes for each run (`preparePyreflyRun`, ADR-078).
 * - Rust uses rust-analyzer's built-in `scip` command.
 * - Dart, PHP, and Debian use the executables published by scip-dart,
 *   scip-php, and debian-lsp respectively.
 *
 * scip-clang has no `index` subcommand and requires a compilation database.
 * rust-analyzer and debian-lsp require an explicit source-root argument:
 * debian-lsp gets `.`, and rust-analyzer gets each Cargo workspace root.
 * scip-java runs in each Maven or Gradle root, scip_dart in each Dart
 * package, and scip-go once for each Go module.
 */
/**
 * Records the fields that a merge or the path prefix of one indexer drops
 * (the decode budget of SCIP data), as the merge of the language shards
 * does.
 */
function emitDroppedEntries(indexer: ScipIndexerId, documents: number): void {
  if (documents > 0)
    tryEmitIndexEvent("codesearch.index.scip.documents_dropped", {
      indexer,
      documents,
    })
}

export const SCIP_INDEXER_ARGV: Readonly<
  Record<Exclude<ScipIndexerId, NoDirectArgv>, readonly string[]>
> = {
  go: ["scip-go", "index"],
  typescript: ["scip-tsrs", "index"],
  java: ["scip-java", "index"],
  rust: ["rust-analyzer", "scip"],
  clang: ["scip-clang", "--compdb-path=compile_commands.json"],
  // Sorbet needs a path: a repository seldom has a sorbet/config. scip-ruby
  // ignores the Sorbet config of the repository (--no-config). Thus it also
  // ignores the --ignore lines of the repository; we accept that cost. No
  // --gem-metadata: scip-ruby reads the gem name from the gemspec, and the
  // version "latest" when it cannot read it. With no gemspec, the name is
  // the folder name, which is enough inside one index.
  ruby: ["scip-ruby", "--no-config", "."],
  dart: ["scip_dart"],
  php: ["scip-php"],
  // --offline: no bug queries to Debian's servers. The index is the same.
  debian: ["debian-lsp", "scip", "--offline", "."],
}

/**
 * The wall-clock limit of one SCIP indexer job, in ms. A job holds the one
 * SCIP slot and, while it runs, no git network command runs (ADR-079,
 * decision 7): so no clone of any repository starts until it ends. Each
 * limit is about 3 times the p99 of `scip.indexer.process` in production for
 * the 14 days before the new data folder was in use, from 2 to 10
 * minutes. A job past its limit ends through the wrapper and is a skip with
 * the reason `timeout`. Go writes its build cache for each package, so the
 * next run starts from the part that this run built.
 */
export const SCIP_JOB_TIMEOUT_MS: Readonly<Record<ScipIndexerId, number>> = {
  typescript: 152_000,
  python: 413_000,
  go: 120_000,
  rust: 120_000,
  ruby: 120_000,
  dart: 120_000,
  dotnet: 120_000,
  java: 120_000,
  debian: 120_000,
  clang: 120_000,
  php: 120_000,
}

/** A SCIP indexer job that ran past its wall-clock limit. */
class ScipJobTimeoutError extends Error {
  constructor(indexerId: ScipIndexerId, timeoutMs: number) {
    super(
      `SCIP indexer "${indexerId}" did not finish in ${timeoutMs} ms, so it was stopped`,
    )
  }
}

/**
 * scip-ruby ended on SIGSEGV or SIGABRT. scip-ruby 0.4.7 crashes on some
 * valid Ruby code (a bad_alloc while it formats a type error), and a crash
 * on one file stops the index of the whole checkout. Only scip-ruby gives
 * this error: a crash of another indexer stays a failure. The message keeps
 * the end of the stderr (the backtrace of Sorbet), as the error of a failed
 * exit does.
 */
class ScipRubyCrashError extends Error {
  constructor(exitCode: number, stderr: string) {
    super(
      `SCIP indexer "ruby" crashed with exit code ${exitCode}${stderr.trim() ? `: ${stderr.trim().slice(-2000)}` : ""}`,
    )
  }
}

export const SCIP_INDEXER_OUTPUT_FLAG: Readonly<
  Record<Exclude<ScipIndexerId, NoDirectArgv>, string | null>
> = {
  go: "--output",
  typescript: "--output",
  java: "--output",
  rust: "--output",
  clang: "--index-output-path",
  ruby: "--index-file",
  dart: "--output",
  php: null,
  debian: "-o",
}

function isErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === code
  )
}

async function removeFileBestEffort(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined)
}

async function moveIndexerOutput(
  generatedPath: string,
  shardPath: string,
): Promise<void> {
  await mkdir(dirname(shardPath), { recursive: true })
  try {
    await rename(generatedPath, shardPath)
  } catch (error) {
    if (!isErrorWithCode(error, "EXDEV")) throw error
    // Copy from one descriptor of a regular file that the job wrote, so that
    // a job cannot swap in a symlink after a check.
    const source = await openJobOutputFile(generatedPath)
    const target = await open(shardPath, "w")
    try {
      const buffer = Buffer.alloc(1024 * 1024)
      for (let position = 0; ;) {
        const { bytesRead } = await source.read(
          buffer,
          0,
          buffer.length,
          position,
        )
        if (bytesRead === 0) break
        await target.write(buffer, 0, bytesRead)
        position += bytesRead
      }
    } finally {
      await Promise.all([source.close(), target.close()])
    }
    await rm(generatedPath)
  }
}

async function runIndexerProcess(input: {
  indexerId: ScipIndexerId
  /** The repository of the checkout: its cache and job folder (ADR-079). */
  orgId: string
  repoId: string
  checkoutPath: string
  /** The argv, or a function that makes it in the temp folder of the job. */
  argv: string[] | ((tempDir: string) => Promise<string[]>)
  /**
   * The paths of the argv that the job writes outside its grants (the shard
   * beside the checkout), and the files that the broker wrote there for the
   * job to read (a config file beside the shard).
   */
  outputs?: string[]
  inputs?: string[]
  env?: Record<string, string | undefined>
  /** Node heap for Node-based indexers; set after the env allowlist. */
  heapMb?: number
  /** Stop the process as a memory-fit failure above this RSS. */
  rssLimitMb?: number
}): Promise<void> {
  await withScipIndexerSlot(async () => {
    await boundIndexerCacheBestEffort()
    // The layout and the scope gid of the repository (ADR-079): the checkout
    // sandbox runs the job with this gid as its one supplementary group.
    const scopeGid = await prepareRepositoryScope(input.orgId, input.repoId)
    const cacheDir = repositoryIndexerCacheDir(input.orgId, input.repoId)
    await withIndexerJobDir(
      {
        jobsDir: repositoryJobsDir(input.orgId, input.repoId),
        cacheDir,
      },
      (tempDir) =>
        trace.getTracer("codesearch").startActiveSpan(
          "scip.indexer.process",
          {
            attributes: {
              "scip.indexer": input.indexerId,
              ...(input.heapMb ? { "scip.process.heap_mb": input.heapMb } : {}),
              ...(input.rssLimitMb === undefined
                ? {}
                : { "scip.process.rss_limit_mb": input.rssLimitMb }),
            },
          },
          async (span) => {
            try {
              const argv =
                typeof input.argv === "function"
                  ? await input.argv(tempDir)
                  : input.argv
              await runIndexerSubprocess(
                { ...input, argv, tempDir, cacheDir, scopeGid },
                span,
              )
            } catch (error) {
              const message = errorMessage(error)
              span.recordException(error instanceof Error ? error : message)
              span.setStatus({ code: SpanStatusCode.ERROR, message })
              throw error
            } finally {
              span.end()
            }
          },
        ),
    )
  })
}

/**
 * Above 20 GB in the indexer caches of all repositories, remove the caches of
 * the least recently used repositories, before an indexer starts. A failed
 * check does not stop the index run.
 */
async function boundIndexerCacheBestEffort(): Promise<void> {
  try {
    const { bytes, removed } = await boundIndexerCache(
      INDEXER_CACHE_DIR,
      20 * 1024 ** 3,
    )
    if (removed > 0) {
      tryEmitIndexEvent("codesearch.index.scip.indexer_caches_evicted", {
        bytes,
        removedRepositoryCaches: removed,
      })
    }
  } catch (error) {
    tryEmitIndexEvent("codesearch.index.scip.indexer_cache_bound_failed", {
      error: errorMessage(error),
    })
  }
}

async function runIndexerSubprocess(
  input: Parameters<typeof runIndexerProcess>[0] & {
    argv: string[]
    tempDir: string
    cacheDir: string
    scopeGid: number | undefined
  },
  span: Span,
): Promise<void> {
  // The job writes only its checkout, its cache and its job folder (ADR-079,
  // decision 3). An output beside the checkout goes to the job folder for the
  // run, and the broker moves it back after the run.
  const jobDir = dirname(input.tempDir)
  const write = [
    checkoutRoot(input.checkoutPath, input.orgId, input.repoId),
    input.cacheDir,
    jobDir,
  ]
  const { argv, outputs } = redirectOutputs(input.argv, {
    outputs: input.outputs ?? [],
    // The folder of the repository: its checkouts, shards and job folders.
    outputRoot: dirname(repoCheckoutsDir(input.orgId, input.repoId)),
    granted: write,
    // The job cannot replace the job folder itself: its parent is root's.
    outputDir: jobDir,
  })

  const timeoutMs = SCIP_JOB_TIMEOUT_MS[input.indexerId]
  let result: SandboxResult
  try {
    result = await withJobHeartbeat(input.indexerId, () =>
      startSandboxJob({
        kind: "scip",
        orgId: input.orgId,
        scopeGid: input.scopeGid,
        read: input.inputs ?? [],
        write,
        // scip-clang makes its worker queues in /dev/shm (ADR-079, decision 6).
        scratch: input.indexerId === "clang",
        argv: childArgv(argv, { ...input, cwd: input.checkoutPath }),
        cwd: input.checkoutPath,
        env: {
          ...indexerChildEnv(input.env),
          ...indexerCacheEnv(input.cacheDir, input.tempDir),
          ...(input.heapMb
            ? { NODE_OPTIONS: `--max-old-space-size=${input.heapMb}` }
            : {}),
        },
        rssLimitMb: input.rssLimitMb,
        timeoutMs,
      }),
    )
    await moveOutputsBack(outputs)
  } catch (error) {
    throw new Error(
      `SCIP indexer "${input.indexerId}" failed in the checkout sandbox (${input.argv.join(" ")}): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    )
  }

  const { exitCode, stdout, stderr } = result
  const outcome = result.timedOut
    ? "timeout"
    : result.overMemoryLimit
      ? "memory"
      : exitCode === 0
        ? "ok"
        : "exit"
  span.setAttributes({
    "process.exit.code": exitCode,
    // The peak memory of the job, for the ingestion profile.
    "scip.process.max_rss_mb": Math.round(result.peakRssMb),
    // The production check counts the jobs that ran past their limit.
    "scip.process.outcome": outcome,
  })
  if (outcome === "timeout") {
    tryEmitIndexEvent("codesearch.index.scip.timeout", {
      indexerId: input.indexerId,
      timeoutMs,
    })
    throw new ScipJobTimeoutError(input.indexerId, timeoutMs)
  }
  if (outcome === "memory") {
    tryEmitIndexEvent("codesearch.index.memory_exceeded", {
      indexerId: input.indexerId,
      rssLimitMb: input.rssLimitMb,
    })
    throw new Error(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  }
  if (
    input.indexerId === "ruby" &&
    (exitCode === 128 + constants.signals.SIGSEGV ||
      exitCode === 128 + constants.signals.SIGABRT)
  ) {
    throw new ScipRubyCrashError(exitCode, stderr)
  }
  // scip-ruby (Sorbet) exits with 100 at the end of a full run that found
  // errors in the code, for example a gemspec version that it cannot read.
  // It still writes the full index (the last argument). A critical error
  // exits with 10. Exit 100 with no index fails with the stderr of Sorbet.
  const acceptedSorbetErrorExit =
    input.indexerId === "ruby" &&
    exitCode === 100 &&
    (await lstat(input.argv.at(-1) as string).then(
      (shard) => shard.isFile() && shard.size > 0,
      () => false,
    ))
  if (exitCode !== 0 && !acceptedSorbetErrorExit) {
    if (exitCode === 137) {
      tryEmitIndexEvent("codesearch.index.memory_exceeded", {
        indexerId: input.indexerId,
        exitCode,
      })
    }
    throw errorFromIndexerExit({
      exitCode,
      stderr,
      stdout,
      headline: `SCIP indexer "${input.indexerId}" failed with exit code ${exitCode} (${input.argv.join(" ")})`,
    })
  }
}

/**
 * The root of the checkout of `checkoutPath`: a Go run starts in a module
 * folder, but the job writes the whole checkout.
 */
function checkoutRoot(
  checkoutPath: string,
  orgId: string,
  repoId: string,
): string {
  const checkouts = repoCheckoutsDir(orgId, repoId)
  const inside = relative(checkouts, checkoutPath)
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside))
    return checkoutPath
  return join(checkouts, inside.split(sep)[0] as string)
}

async function verifyShard(
  indexerId: ScipIndexerId,
  shardPath: string,
): Promise<void> {
  let shardStat: Awaited<ReturnType<typeof lstat>>
  try {
    // lstat: a job can put a symlink at its output (ADR-079, decision 4).
    shardStat = await lstat(shardPath)
  } catch (error) {
    if (isErrorWithCode(error, "ENOENT")) {
      throw new Error(
        `SCIP indexer "${indexerId}" exited successfully but did not produce ${shardPath}`,
        { cause: error },
      )
    }
    throw error
  }

  if (!shardStat.isFile()) {
    throw new Error(
      `SCIP indexer "${indexerId}" produced ${shardPath}, but it is not a regular file`,
    )
  }
  if (shardStat.size === 0) {
    throw new Error(
      `SCIP indexer "${indexerId}" produced an empty shard at ${shardPath}`,
    )
  }
}

/**
 * The result of one SCIP indexer run. `issue`: the repository shows the gap.
 * `skipped`: the indexer skipped the whole checkout (or each of its roots),
 * and the shard is empty: the first reason by root name.
 */
type ScipRunResult = { issue?: string; skipped?: SkipReason }

/**
 * Run one SCIP indexer fail-closed and write its index to the requested shard.
 * Indexers with output flags write there directly. TypeScript returns an
 * `issue` when only some of its projects could be indexed.
 *
 * Each indexer runs in the checkout sandbox, which reads only its checkout
 * (ADR-079), and each write of the root broker into the checkout is contained
 * (`inCheckoutFolder`). Python keeps the check of ADR-078 until CTX-1899: it
 * skips a checkout with a symlink to a path outside it, and writes an empty
 * shard. The lock of the checkout (`withCheckoutLock`) holds from the scan
 * until each process of the run has ended, so no other run on the checkout
 * (its TypeScript workspace links, or a job that writes the checkout) adds a
 * link between them, and no broker git command changes the checkout while
 * the indexer can write it. It also locks the checkout against a second task
 * on the same volume. The runs on one checkout start in the order they were
 * requested.
 */
export function runScipIndexer(input: {
  indexerId: ScipIndexerId
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  return withCheckoutLock(input.checkoutPath, () =>
    runScipIndexerInCheckout(input),
  )
}

/**
 * A job past its wall-clock limit, or a crash of scip-ruby, is a skip with
 * an empty shard, and its phase gives an `issue` (`GAP_TEXT`). An indexer
 * that runs a job for each root or project skips only that root on a
 * timeout.
 */
async function runScipIndexerInCheckout(
  input: Parameters<typeof runScipIndexer>[0],
): Promise<ScipRunResult> {
  try {
    return await runScipIndexerOfLanguage(input)
  } catch (error) {
    const gap =
      error instanceof ScipJobTimeoutError
        ? "timeout"
        : error instanceof ScipRubyCrashError
          ? "indexer_crashed"
          : undefined
    if (!gap) throw error
    await skipWithEmptyShard(
      input.indexerId,
      resolve(input.shardPath),
      gap,
      error,
    )
    return {
      issue: recordIssue(input.indexerId, { kind: "missing", gap }),
      skipped: gap,
    }
  }
}

async function runScipIndexerOfLanguage(
  input: Parameters<typeof runScipIndexer>[0],
): Promise<ScipRunResult> {
  const shardPath = resolve(input.shardPath)

  const outside =
    input.indexerId === "python"
      ? await findSymlinksOutsideCheckout(input.checkoutPath)
      : []
  if (outside.length > 0) {
    const more = outside.length > 3 ? ` and ${outside.length - 3} more` : ""
    return skipWithEmptyShard(
      input.indexerId,
      shardPath,
      "symlink_outside_checkout",
      new Error(
        `The repository has symlinks to paths outside it (${outside.slice(0, 3).join(", ")}${more})`,
      ),
    )
  }

  // The MSBuild build host of scip-dotnet needs a UNIX socket in /tmp, and a
  // job makes no socket (ADR-079, decisions 5 and 6). C# skips until a build
  // host with no socket exists.
  if (input.indexerId === "dotnet") {
    return skipWithEmptyShard("dotnet", shardPath, "sandbox_unsupported")
  }

  if (input.indexerId === "typescript") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runTypeScriptIndexer({ ...input, shardPath })
  }
  if (input.indexerId === "rust") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runRustIndexer({ ...input, shardPath })
  }
  if (input.indexerId === "java") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runJavaIndexer({ ...input, shardPath })
  }
  if (input.indexerId === "go") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runGoIndexer({ ...input, shardPath })
  }
  if (input.indexerId === "dart") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runDartIndexer({ ...input, shardPath })
  }
  // Root reads the entry, so lstat follows no link of the repository: a
  // symlink skips as a missing file does, whatever its target is.
  if (
    input.indexerId === "clang" &&
    !(await lstat(join(input.checkoutPath, "compile_commands.json")).then(
      (entry) => entry.isFile(),
      () => false,
    ))
  ) {
    await skipWithEmptyShard("clang", shardPath, "no_compilation_database")
    return {
      issue: recordIssue("clang", {
        kind: "missing",
        gap: "no_compilation_database",
      }),
      skipped: "no_compilation_database",
    }
  }

  if (input.indexerId === "python") {
    await runPythonIndexer({ ...input, shardPath })
    return {}
  }

  const indexerId = input.indexerId
  const outputFlag = SCIP_INDEXER_OUTPUT_FLAG[indexerId]
  if (outputFlag) {
    await mkdir(dirname(shardPath), { recursive: true })
    const argv = [...SCIP_INDEXER_ARGV[indexerId], outputFlag, shardPath]
    await rm(shardPath, { force: true })
    try {
      await runIndexerProcess({
        ...input,
        argv,
        outputs: [shardPath],
        rssLimitMb: indexerProcessMemoryMb(),
      })
      await verifyShard(input.indexerId, shardPath)
    } catch (error) {
      await removeFileBestEffort(shardPath)
      throw error
    }
    return {}
  }

  const skipReason =
    input.indexerId === "php"
      ? await phpSkipReason(input.checkoutPath)
      : undefined
  if (skipReason) {
    await skipWithEmptyShard(indexerId, shardPath, skipReason)
    const gap = skipGap(skipReason, undefined)
    return gap
      ? {
          issue: recordIssue(indexerId, { kind: "missing", gap }),
          skipped: skipReason,
        }
      : { skipped: skipReason }
  }
  await mkdir(dirname(shardPath), { recursive: true })
  const generatedPath = join(resolve(input.checkoutPath), "index.scip")
  const temporaryPath = join(
    dirname(shardPath),
    `.${basename(shardPath)}.${randomUUID()}.tmp`,
  )
  await rm(generatedPath, { force: true })
  await rm(shardPath, { force: true })

  try {
    await runIndexerProcess({
      ...input,
      argv: [...SCIP_INDEXER_ARGV[indexerId]],
      rssLimitMb: indexerProcessMemoryMb(),
    })
    await moveIndexerOutput(generatedPath, temporaryPath)
    await rename(temporaryPath, shardPath)
    await verifyShard(input.indexerId, shardPath)
  } catch (error) {
    await Promise.all([
      removeFileBestEffort(generatedPath),
      removeFileBestEffort(temporaryPath),
      removeFileBestEffort(shardPath),
    ])
    if (isErrorWithCode(error, "ENOENT")) {
      throw new Error(
        `SCIP indexer "${input.indexerId}" exited successfully but did not produce ${generatedPath}`,
        { cause: error },
      )
    }
    throw error
  }
  return {}
}

/** A skip of the whole checkout, with an empty shard. */
async function skipWithEmptyShard(
  indexerId: ScipIndexerId,
  shardPath: string,
  reason: SkipReason,
  error?: unknown,
): Promise<ScipRunResult> {
  await mkdir(dirname(shardPath), { recursive: true })
  skipIndexer({ indexerId }, reason, error)
  await writeEmptyShard(shardPath)
  return { skipped: reason }
}

/**
 * Index the Python files with pyrefly (ADR-078). `runScipIndexer` skips a
 * checkout with a symlink to a path outside it.
 */
async function runPythonIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<void> {
  await mkdir(dirname(input.shardPath), { recursive: true })
  await rm(input.shardPath, { force: true })
  try {
    await runIndexerProcess({
      indexerId: "python",
      orgId: input.orgId,
      repoId: input.repoId,
      checkoutPath: input.checkoutPath,
      env: input.env,
      // pyrefly has no heap flag: the RSS watch keeps it inside its share.
      rssLimitMb: indexerProcessMemoryMb(),
      outputs: [input.shardPath],
      argv: async (runDir) =>
        preparePyreflyRun({
          checkoutPath: input.checkoutPath,
          shardPath: input.shardPath,
          runDir,
          threads: await pyreflyThreads(),
        }),
    })
    await verifyShard("python", input.shardPath)
  } catch (error) {
    await removeFileBestEffort(input.shardPath)
    throw error
  }
}

/**
 * The pyrefly threads: the CPU share of one process slot. Only one SCIP
 * indexer runs at a time, and `zoekt-index` can use the other slots. In
 * production (two vCPUs, two slots) it is one thread.
 */
async function pyreflyThreads(): Promise<number> {
  const cpuMax = await readFile("/sys/fs/cgroup/cpu.max", "utf8").catch(
    () => undefined,
  )
  return slotCpuShare({
    cpuMax,
    cpus: availableParallelism(),
    slots: getIndexerProcessConcurrency(),
  })
}

/**
 * The whole CPUs of one process slot, at least one. A container can see the
 * CPUs of its host, so the CPU limit of the cgroup (`cpu.max` of cgroup v2:
 * `<quota> <period>`, or `max <period>` with no limit) counts when it is
 * lower.
 */
export function slotCpuShare(input: {
  cpuMax: string | undefined
  cpus: number
  slots: number
}): number {
  const [quota, period] = (input.cpuMax ?? "").trim().split(/\s+/).map(Number)
  const limit =
    quota && period && quota > 0 && period > 0 ? quota / period : Infinity
  return Math.max(1, Math.floor(Math.min(input.cpus, limit) / input.slots))
}

/**
 * The memory of one SCIP indexer process. Only one SCIP indexer runs at a
 * time (`withScipIndexerSlot`), so it gets the part of 80% of the container
 * that the other users leave (CTX-1837):
 *
 * - the service: 1024 MB. In production, the service and Zoekt used about
 *   1.5 GB beside one indexer (#810).
 * - one `zoekt-index` in each other process slot: 640 MB each. Its peak on
 *   vscode was 577 MB.
 *
 * In a 6 GiB container with two slots, it is 3251 MB. With no memory limit,
 * it is undefined.
 */
function indexerProcessMemoryMb(): number | undefined {
  const memoryMb = process.constrainedMemory() / 1024 / 1024
  if (!memoryMb) return undefined
  const zoektMb = (getIndexerProcessConcurrency() - 1) * 640
  return Math.floor(memoryMb * 0.8) - 1024 - zoektMb
}

/**
 * The V8 heap of a Node-based indexer (scip-typescript for a Svelte
 * project): the process memory less 256 MB outside the heap (it was about
 * 170 MB). In a 6 GiB container with two slots, the heap is 2995 MB. With no
 * memory limit, the heap is 4096 MB. The heap is never less than 512 MB.
 */
function nodeIndexerHeapMb(): number {
  const memoryMb = indexerProcessMemoryMb()
  if (memoryMb === undefined) return 4096
  return Math.max(512, Math.min(8192, memoryMb - 256))
}

type ProjectOutcome =
  | { status: "indexed"; shard: string }
  | { status: "empty" }
  | { status: "timeout" }
  | { status: "failed"; error: unknown }

/**
 * Index each TypeScript project in its own process, so that a memory or
 * config failure of one project does not stop the other projects. Then merge
 * the shards of the projects.
 *
 * - scip-tsrs indexes a project. It has no heap flag, so it stops as a
 *   memory-fit failure above the memory of one SCIP indexer, as
 *   rust-analyzer. A project with `.svelte` files runs scip-typescript with
 *   the Node heap. Both write the same messages (ADR-077, decision 5).
 * - Projects without inputs are skipped.
 * - Some projects failing, or a project past its time limit, yields an
 *   `issue` for the repository status.
 * - All failing throws, except in a repository that only has nested configs
 *   and no workspace (e.g. a docs site inside a Go repo): there TypeScript is
 *   incidental, so the run soft-skips with an empty shard.
 */
async function runTypeScriptIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  const workspace = await scanTypeScriptWorkspace(input.checkoutPath)
  const { configPaths, standaloneConfig, cleanup } =
    await prepareTypeScriptWorkspace(input.checkoutPath, workspace)
  const outcomes: Array<{ dir: string; outcome: ProjectOutcome }> = []
  await rm(input.shardPath, { force: true })
  try {
    for (const project of workspace.projects) {
      const configPath = configPaths.get(project.dir) as string
      let outcome = await indexTypeScriptProject({
        ...input,
        configPath,
        svelte: project.svelte,
      })
      // A config error (usually an `extends` base only an install provides):
      // retry once with the project's own config without `extends`.
      if (outcome.status === "failed" && hasConfigDiagnostics(outcome.error)) {
        const retry = await indexTypeScriptProject({
          ...input,
          configPath: await standaloneConfig(project.dir),
          svelte: project.svelte,
        })
        if (retry.status !== "failed") {
          tryEmitIndexEvent(
            "codesearch.index.scip.typescript_extends_dropped",
            {
              project: project.dir || ".",
              error: errorMessage(outcome.error),
            },
          )
          outcome = retry
        }
      }
      if (outcome.status === "failed") {
        tryEmitIndexEvent("codesearch.index.scip.typescript_project_failed", {
          project: project.dir || ".",
          error: errorMessage(outcome.error),
        })
      }
      outcomes.push({ dir: project.dir, outcome })
    }
    const shards = outcomes.flatMap(({ outcome }) =>
      outcome.status === "indexed" ? [outcome.shard] : [],
    )
    const failed = outcomes.flatMap(({ dir, outcome }) =>
      outcome.status === "failed" ? [{ dir, error: outcome.error }] : [],
    )
    const timedOut = outcomes.flatMap(({ dir, outcome }) =>
      outcome.status === "timeout" ? [dir] : [],
    )
    const missing = [...failed.map(({ dir }) => dir), ...timedOut]
    const recordedIssue = () =>
      recordIssue(
        "typescript",
        {
          kind: "incomplete",
          missing: missing.length,
          total: workspace.projects.length,
          timedOut: timedOut.length,
          gaps: [],
        },
        missing.map((dir) => dir || "."),
      )
    const incidental =
      !workspace.monorepo &&
      !workspace.projects.some((project) => project.dir === "")
    tryEmitIndexEvent("codesearch.index.scip.typescript_projects", {
      projects: workspace.projects.length,
      indexed: shards.length,
      empty: outcomes.length - shards.length - failed.length - timedOut.length,
      timedOut: timedOut.length,
      failed: failed.length,
      failedProjects: failed.map(({ dir }) => dir || "."),
      linkedPackages: workspace.packages.length,
      svelteProjects: workspace.projects.filter(({ svelte }) => svelte).length,
      heapMb: nodeIndexerHeapMb(),
      rssLimitMb: indexerProcessMemoryMb(),
    })

    if (shards.length === 0 && failed.length > 0 && !incidental) {
      throw failed[0]?.error
    }
    if (shards.length === 0) {
      if (failed.length > 0) {
        tryEmitIndexEvent("codesearch.index.scip.typescript_soft_skipped", {
          failedProjects: failed.map(({ dir }) => dir || "."),
        })
      }
      // An Index holding only empty metadata: valid, and not a 0-byte file.
      await writeFile(input.shardPath, new Uint8Array([0x0a, 0x00]))
      return timedOut.length > 0
        ? { issue: recordedIssue(), skipped: "timeout" }
        : {}
    }
    const [onlyShard] = shards
    if (shards.length === 1 && onlyShard) {
      await rename(onlyShard, input.shardPath)
    } else {
      const merged = await mergeScipShardFiles(shards, input.shardPath, {
        dedupe: true,
      })
      emitDroppedEntries("typescript", merged.droppedEntries)
    }
    await verifyShard("typescript", input.shardPath)
    return missing.length === 0 ? {} : { issue: recordedIssue() }
  } catch (error) {
    await removeFileBestEffort(input.shardPath)
    throw error
  } finally {
    await Promise.all(
      outcomes.flatMap(({ outcome }) =>
        outcome.status === "indexed"
          ? [removeFileBestEffort(outcome.shard)]
          : [],
      ),
    )
    await cleanup()
  }
}

/**
 * Index one TypeScript project with scip-tsrs, which stops above the memory
 * of one SCIP indexer. A project with `.svelte` files runs scip-typescript
 * with the Node heap: scip-tsrs does not index Svelte (ADR-077, decision 6),
 * and scip-typescript writes the same symbol strings and messages.
 */
async function indexTypeScriptProject(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
  configPath: string
  svelte: boolean
}): Promise<ProjectOutcome> {
  const { argv, heapMb, rssLimitMb } = input.svelte
    ? {
        argv: ["scip-typescript", "index"],
        heapMb: nodeIndexerHeapMb(),
        rssLimitMb: undefined,
      }
    : {
        argv: SCIP_INDEXER_ARGV.typescript,
        heapMb: undefined,
        rssLimitMb: indexerProcessMemoryMb(),
      }
  const project = relative(input.checkoutPath, dirname(input.configPath)) || "."
  const shard = join(
    dirname(input.shardPath),
    `.${basename(input.shardPath)}.${randomUUID()}.tmp`,
  )
  return trace.getTracer("codesearch").startActiveSpan(
    "scip.typescript.project",
    {
      attributes: {
        "scip.project": project,
        "scip.typescript.indexer": argv[0],
        ...(heapMb === undefined ? {} : { "scip.heap_mb": heapMb }),
      },
    },
    async (span): Promise<ProjectOutcome> => {
      try {
        await runIndexerProcess({
          indexerId: "typescript",
          orgId: input.orgId,
          repoId: input.repoId,
          checkoutPath: input.checkoutPath,
          env: input.env,
          heapMb,
          rssLimitMb,
          argv: [...argv, "--output", shard, input.configPath],
          outputs: [shard],
        })
        await verifyShard("typescript", shard)
        span.setAttribute("scip.outcome", "indexed")
        return { status: "indexed", shard }
      } catch (error) {
        await removeFileBestEffort(shard)
        // A project past its limit is a skip: the other projects go on.
        if (error instanceof ScipJobTimeoutError) {
          skipIndexer(
            { indexerId: "typescript", root: project },
            "timeout",
            error,
          )
          span.setAttribute("scip.outcome", "skipped")
          return { status: "timeout" }
        }
        const message = errorMessage(error)
        // Nothing to index, as opposed to a config that failed to load
        // (which also ends in "no files got indexed", after diagnostics).
        if (
          /no files got indexed|no indexable files in project/.test(message) &&
          !hasConfigDiagnostics(error)
        ) {
          span.setAttribute("scip.outcome", "empty")
          return { status: "empty" }
        }
        span.setAttribute("scip.outcome", "failed")
        span.recordException(error instanceof Error ? error : message)
        span.setStatus({ code: SpanStatusCode.ERROR, message })
        return { status: "failed", error }
      } finally {
        span.end()
      }
    },
  )
}

/**
 * The reason codes of `codesearch.index.scip.skipped`. The CTX-1863 alert
 * reads them; apps/codesearch/AGENTS.md points here.
 */
export const SKIP_REASONS = [
  "sandbox_unsupported",
  "no_compilation_database",
  "no_vendor_directory",
  "vendor_without_reference",
  "php_parser_conflict",
  "no_build_root",
  "build_failed",
  "no_semanticdb",
  "kotlin_compiler_incompatible",
  "no_package",
  "pubspec_unreadable",
  "index_failed",
  "no_module",
  "symlink_outside_checkout",
  "timeout",
  "indexer_crashed",
] as const

export type SkipReason = (typeof SKIP_REASONS)[number]

/**
 * The skip reasons with no gap: the skip is clean, there is nothing to
 * index. Each other reason is a gap: the skip leaves code with no index. A
 * skip with a gap is still no failure (the phase succeeds, and the SCIP
 * alert stays quiet), but its phase gives an `issue`, so the repository is
 * `complete_with_issues` and shows the gap (CTX-1929).
 */
const CLEAN_SKIPS = [
  "no_build_root",
  "no_package",
  "no_module",
  // The sandbox cannot run scip-dotnet: its build host needs a socket.
  "sandbox_unsupported",
  // A refusal for safety, not a missing build (ADR-078, decision 3).
  "symlink_outside_checkout",
] as const satisfies readonly SkipReason[]

/**
 * A gap: the skip reason of a gap, or `build_offline`, a build that failed
 * because it cannot download. The run report of a sandbox carries the code,
 * never the text (ADR-081, decision 2), and `scipIssueText` gives the same
 * text on each path.
 */
type ScipGap =
  | Exclude<SkipReason, (typeof CLEAN_SKIPS)[number]>
  | "build_offline"

/**
 * The text of each gap, in words that a user can act on, and of
 * `no_capacity`: only the broker of an index run in a sandbox gives it, when
 * no instance could launch for the run.
 */
const GAP_TEXT: Record<ScipGap | "no_capacity", string> = {
  build_failed: "The build failed",
  build_offline:
    "The build cannot download its plugins or dependencies, because indexers run with no network",
  no_compilation_database:
    "The repository has no compile_commands.json file at its root, which scip-clang needs",
  no_semanticdb:
    "The build gave no compiler output for scip-java, which can happen when the build sets its own compiler options",
  kotlin_compiler_incompatible:
    "scip-java does not support the Kotlin compiler version of the build",
  pubspec_unreadable: "A pubspec.yaml file does not parse",
  index_failed:
    "scip_dart could not index the package with only the packages of the repository, because indexers download no packages",
  no_vendor_directory:
    "The repository has no vendor folder, and indexers download no dependencies",
  vendor_without_reference:
    "The vendor folder was installed outside git, so scip-php cannot index it",
  php_parser_conflict:
    "The vendor folder has nikic/php-parser 5, which scip-php cannot run with",
  timeout: "The indexer did not end in its time limit",
  no_capacity:
    "No sandbox could start for the index run in its time limit, and the next index run tries again",
  // Only scip-ruby gives this gap (`ScipRubyCrashError`).
  indexer_crashed:
    "scip-ruby stopped with a crash on the code of the repository",
}

/**
 * The codes of the gaps, for the schema of the run report. A run cannot give
 * `no_capacity`: only the broker knows that no instance could launch.
 */
export const SCIP_GAPS = Object.keys(GAP_TEXT).filter(
  (gap) => gap !== "no_capacity",
) as [ScipGap, ...ScipGap[]]

/**
 * The gap of a skip, or null for a clean skip. A Java build that cannot
 * download its plugins or dependencies says so: each indexer runs with no
 * network (ADR-079), so most Maven and Gradle builds stop there.
 */
function skipGap(reason: SkipReason, error: unknown): ScipGap | null {
  if (
    reason === "build_failed" &&
    /could not (?:be )?resolve|could not transfer|could not GET|UnknownHostException|unknown host|offline mode|Non-resolvable/i.test(
      errorMessage(error),
    )
  )
    return "build_offline"
  return isCleanSkip(reason) ? null : reason
}

function isCleanSkip(
  reason: SkipReason,
): reason is (typeof CLEAN_SKIPS)[number] {
  return (CLEAN_SKIPS as readonly SkipReason[]).includes(reason)
}

/**
 * The issue of an indexer run as codes and counts, with no root name: the
 * run report of a sandbox carries it (`contract.ts`).
 *
 * - `missing`: the indexer indexed no code, because of one gap.
 * - `incomplete`: `missing` of `total` roots or projects got no index.
 *   `timedOut` of them passed their time limit (TypeScript projects).
 *   `gaps` are the gaps of the skipped roots, in the order of the root
 *   names, each once.
 */
export type ScipIssue =
  | { kind: "missing"; gap: ScipGap }
  | {
      kind: "incomplete"
      missing: number
      total: number
      timedOut: number
      gaps: ScipGap[]
    }

/**
 * The words of the issue of each indexer that has one: a lookup table of
 * `scipIssueText`, beside the gap texts.
 */
const ISSUE_LABELS: Partial<
  Record<ScipIndexerId, { subject: string; units?: string }>
> = {
  typescript: { subject: "TypeScript code intelligence", units: "projects" },
  rust: {
    subject: "Rust code intelligence",
    units: "Cargo workspace roots",
  },
  java: { subject: "Java code intelligence", units: "build roots" },
  dart: { subject: "Dart code intelligence", units: "packages" },
  go: { subject: "Go code intelligence", units: "Go modules" },
  clang: { subject: "C and C++ code intelligence" },
  php: { subject: "PHP code intelligence" },
  ruby: { subject: "Ruby code intelligence" },
}

/**
 * The issue text of the repository status. `names`: the roots or projects
 * with no index, in the order of the issue. The in-container path has the
 * names; the run report of a sandbox has none, so its text names no root.
 */
export function scipIssueText(
  indexerId: ScipIndexerId,
  issue: ScipIssue | { kind: "missing"; gap: "no_capacity" },
  names: readonly string[] = [],
): string {
  const generic = `Code intelligence (${indexerId})`
  const label = ISSUE_LABELS[indexerId]
  if (issue.kind === "missing")
    return `${issue.gap === "timeout" ? generic : (label?.subject ?? generic)} is missing. ${GAP_TEXT[issue.gap]}.`
  const more = names.length > 3 ? ` and ${names.length - 3} more` : ""
  const listed =
    names.length > 0 ? ` (${names.slice(0, 3).join(", ")}${more})` : ""
  const timedOut =
    issue.timedOut > 0
      ? `. ${GAP_TEXT.timeout} for ${issue.timedOut} of them`
      : ""
  const causes = issue.gaps.map((gap) => ` ${GAP_TEXT[gap]}.`).join("")
  return `${label?.subject ?? generic} is incomplete: ${issue.missing} of ${issue.total} ${label?.units ?? "roots"} could not be indexed${listed}${timedOut}${causes ? `.${causes}` : ""}`
}

/**
 * The class of a failed indexer run, as the SCIP alert classes the error of
 * its phase (ctxpipe Services, "SCIP indexer failing"). The run report of a
 * sandbox carries the class, never the error text (ADR-081, decision 2).
 */
export type ScipFailure =
  | { class: "exit"; exitCode: number }
  | { class: (typeof SCIP_FAILURE_CLASSES)[number] }

/** The classes of a failure with no exit code. */
export const SCIP_FAILURE_CLASSES = [
  "memory",
  "did_not_start",
  "no_index",
  "empty_index",
  "other",
] as const

/**
 * The class of the error of a failed indexer run, with the patterns of the
 * SCIP alert, in its order.
 */
export function scipFailureOf(error: unknown): ScipFailure {
  if (isMemoryFitFailure(error)) return { class: "memory" }
  const message = errorMessage(error)
  if (/failed to start/.test(message)) return { class: "did_not_start" }
  const exit = /failed with exit code ([0-9]+)/.exec(message)?.[1]
  if (exit !== undefined && Number(exit) <= 255)
    return { class: "exit", exitCode: Number(exit) }
  if (/did not produce/.test(message)) return { class: "no_index" }
  if (/empty shard/.test(message)) return { class: "empty_index" }
  return { class: "other" }
}

/**
 * The error text of a failed indexer run in a sandbox, from its class: the
 * SCIP alert gives it the same class as the error of the in-container path.
 */
export function scipFailureText(
  indexerId: ScipIndexerId,
  failure: ScipFailure,
): string {
  const indexer = `SCIP indexer "${indexerId}"`
  switch (failure.class) {
    case "memory":
      return CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY
    case "did_not_start":
      return `${indexer} failed to start in the index run`
    case "exit":
      return `${indexer} failed with exit code ${failure.exitCode} in the index run`
    case "no_index":
      return `${indexer} did not produce an index in the index run`
    case "empty_index":
      return `${indexer} produced an empty shard in the index run`
    case "other":
      return `${indexer} failed in the index run`
  }
}

/**
 * What the run report of a sandbox needs from the indexer runs of one step
 * (ADR-081, decision 2): the issue as codes, and the count of each skip
 * reason that the runs logged.
 */
export type ScipRunRecord = {
  issue?: ScipIssue
  skips?: Partial<Record<SkipReason, number>>
}

const runRecords = new AsyncLocalStorage<ScipRunRecord>()

/**
 * Runs `fn`, and writes the issue and the skips of each SCIP indexer run in
 * it to `record`. The record keeps what it got when `fn` throws.
 */
export function withScipRunRecord<T>(
  record: ScipRunRecord,
  fn: () => Promise<T>,
): Promise<T> {
  return runRecords.run(record, fn)
}

/** The issue text. It also writes the issue to the record of the run, if any. */
function recordIssue(
  indexerId: ScipIndexerId,
  issue: ScipIssue,
  names?: readonly string[],
): string {
  const record = runRecords.getStore()
  if (record) record.issue = issue
  return scipIssueText(indexerId, issue, names)
}

/**
 * A skip: the indexer cannot index this checkout (or this root), and it is
 * not a failure. `root` is present when the skip is about one root.
 */
function skipIndexer(
  input: { indexerId: ScipIndexerId; root?: string },
  reason: SkipReason,
  error?: unknown,
): void {
  const record = runRecords.getStore()
  if (record)
    record.skips = {
      ...record.skips,
      [reason]: (record.skips?.[reason] ?? 0) + 1,
    }
  tryEmitIndexEvent("codesearch.index.scip.skipped", {
    indexerId: input.indexerId,
    reason,
    ...(input.root === undefined ? {} : { root: input.root || "." }),
    ...(error === undefined ? {} : { error: errorMessage(error) }),
  })
}

/**
 * Why scip-php 0.0.2 cannot index the checkout, from its vendor folder, or
 * undefined. This check reads `installed.php` as text. scip-php itself runs
 * the autoloader of the repository, as other indexers run build scripts.
 *
 * - scip-php reads the dependencies from the vendor folder of the checkout,
 *   and the indexers download no dependency (ADR-079).
 * - scip-php stops when the root package has no reference (a vendor folder
 *   installed outside git).
 * - The autoloader of the repository comes before the one of scip-php, so
 *   nikic/php-parser 5 replaces the version 4 of scip-php, and it stops.
 *
 * An `installed.php` that is too large or that cannot be read is skipped as
 * `no_vendor_directory`.
 */
async function phpSkipReason(
  checkoutPath: string,
): Promise<SkipReason | undefined> {
  const hasAutoload = await isCheckoutFile(checkoutPath, "vendor/autoload.php")
  const installed = hasAutoload
    ? await readContainedFile(
        checkoutPath,
        "vendor/composer/installed.php",
        "",
        4 * 1024 * 1024,
      ).catch(() => undefined)
    : undefined
  if (installed === undefined || !Buffer.isBuffer(installed))
    return "no_vendor_directory"
  const text = installed.toString("utf8")
  const root = phpArrayBody(text, "root")
  if (root === undefined || /'reference'\s*=>\s*null\b/i.test(root))
    return "vendor_without_reference"
  const phpParser = phpArrayBody(text, "nikic/php-parser") ?? ""
  // `version` is 5.0.0.0 for a release, and 9999999-dev for a branch, which
  // has its version in an alias such as 5.x-dev.
  const versions = [
    ...phpParser.matchAll(/'version'\s*=>\s*'(\d+)\./g),
    ...(phpArrayBody(phpParser, "aliases") ?? "").matchAll(/'(\d+)\./g),
  ]
  if (versions.some(([, major]) => Number(major) >= 5))
    return "php_parser_conflict"
  return undefined
}

/**
 * The body of the first `'key' => array(…)` of PHP source, up to its own
 * closing parenthesis, or undefined. One pass over the text, which skips
 * quoted strings, so the time is linear in the size of the text.
 */
function phpArrayBody(source: string, key: string): string | undefined {
  const head = new RegExp(`'${key}'\\s*=>\\s*array\\s*\\(`, "y")
  for (
    let at = source.indexOf(`'${key}'`);
    at !== -1;
    at = source.indexOf(`'${key}'`, at + 1)
  ) {
    head.lastIndex = at
    if (!head.test(source)) continue
    let depth = 1
    for (let i = head.lastIndex; i < source.length; i++) {
      const char = source[i]
      if (char === "'" || char === '"') {
        for (i++; i < source.length && source[i] !== char; i++) {
          if (source[i] === "\\") i++
        }
      } else if (char === "(") depth++
      else if (char === ")" && --depth === 0)
        return source.slice(head.lastIndex, i)
    }
    return undefined
  }
  return undefined
}

/** An Index holding only empty metadata: valid, and not a 0-byte file. */
export async function writeEmptyShard(shardPath: string): Promise<void> {
  await writeFile(shardPath, new Uint8Array([0x0a, 0x00]))
}

/**
 * Index each Cargo workspace root (`findCargoRoots`) in its own
 * rust-analyzer process (`runRootIndexer`).
 *
 * The config file turns off build scripts and proc-macro expansion: the
 * `scip` command needs the override command for this, and the two `enable`
 * settings are for a rust-analyzer that reads them (CTX-1861). The image env
 * pins the Rust toolchain and the compiler. The real-indexer test proves both.
 * rust-analyzer has no heap flag, so a root stops as a memory-fit failure
 * above the memory of one SCIP indexer. Then the root runs again without its
 * dependencies (`cargo.noDeps`): on apache/opendal, the `core` root needed
 * 5938 MB, and 1209 MB without its dependencies (CTX-1880). Its index then
 * has no reference into a dependency, and fewer references into the
 * workspace, because the types of the dependencies are unknown.
 */
async function runRustIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  const { roots, unreadable } = await findCargoRoots(input.checkoutPath)
  const configPath = join(
    dirname(input.shardPath),
    `.rust-analyzer.${randomUUID()}.json`,
  )
  const noDepsConfigPath = join(
    dirname(input.shardPath),
    `.rust-analyzer.${randomUUID()}.json`,
  )
  const config = {
    cargo: {
      buildScripts: { enable: false, overrideCommand: ["/usr/bin/true"] },
    },
    procMacro: { enable: false },
  }
  const argv = (root: string, shard: string, configFile: string) => [
    ...SCIP_INDEXER_ARGV.rust,
    // `./` so that a folder name is never read as a flag.
    `./${root}`,
    "--output",
    shard,
    "--config-path",
    configFile,
  ]
  try {
    await writeFile(configPath, JSON.stringify(config))
    await writeFile(
      noDepsConfigPath,
      JSON.stringify({ ...config, cargo: { ...config.cargo, noDeps: true } }),
    )
    return await runRootIndexer({
      ...input,
      indexerId: "rust",
      roots,
      unreadable: unreadable.map((root) => ({
        root,
        error: new Error("Cargo.toml does not parse"),
      })),
      rssLimitMb: indexerProcessMemoryMb(),
      inputs: [configPath, noDepsConfigPath],
      argv: (root, shard) => argv(root, shard, configPath),
      withoutDependenciesArgv: (root, shard) =>
        argv(root, shard, noDepsConfigPath),
    })
  } finally {
    await Promise.all([configPath, noDepsConfigPath].map(removeFileBestEffort))
  }
}

/**
 * Run scip-java in each Maven or Gradle root (`findJavaRoots`). A root that
 * does not build is a skip with a gap (no network, missing dependencies, a
 * Kotlin compiler that the scip-java plugin does not support, or a build
 * that ignores the compiler flags of scip-java and gives no SemanticDB): the
 * phase succeeds, and its issue names the cause. A checkout with no root is
 * a clean skip. A root that does not fit in memory is a failure.
 */
async function runJavaIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  const roots = await findJavaRoots(input.checkoutPath)
  if (roots.length === 0) {
    skipIndexer({ indexerId: "java" }, "no_build_root")
    await writeEmptyShard(input.shardPath)
    return { skipped: "no_build_root" }
  }
  return runRootIndexer({
    ...input,
    indexerId: "java",
    roots,
    runIn: (root) => ({ dir: root }),
    argv: (_, shard) => [
      ...SCIP_INDEXER_ARGV.java,
      SCIP_INDEXER_OUTPUT_FLAG.java as string,
      shard,
    ],
    // The messages of `runIndexerSubprocess` and `verifyShard`. A start
    // failure, an empty shard and a memory-fit failure stay failures: they
    // are faults of the image or of the run, not of the repository build.
    skipReason: (error) => {
      if (isMemoryFitFailure(error)) return undefined
      const message = errorMessage(error)
      if (
        /AnalyzerRegistrar is incompatible with the current version/.test(
          message,
        )
      )
        return "kotlin_compiler_incompatible"
      if (/exited successfully but did not produce/.test(message))
        return "no_semanticdb"
      if (/failed with exit code/.test(message)) return "build_failed"
      return undefined
    },
  })
}

/**
 * Run scip_dart in each Dart package (`findDartPackages`). scip_dart needs a
 * package config, and `dart pub get` downloads. So the run writes one that
 * names only the packages of the checkout (`writeDartPackageConfigs`), and
 * removes it afterwards. References into other packages are not resolved.
 * A package that scip_dart cannot index then and a pubspec that does not
 * parse are skips with a gap. A checkout with no package is a clean skip.
 */
async function runDartIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  const { packages, unreadable } = await findDartPackages(input.checkoutPath)
  if (packages.length === 0 && unreadable.length === 0) {
    skipIndexer({ indexerId: "dart" }, "no_package")
    await writeEmptyShard(input.shardPath)
    return { skipped: "no_package" }
  }
  const cleanup = await writeDartPackageConfigs(input.checkoutPath, packages)
  try {
    return await runRootIndexer({
      ...input,
      indexerId: "dart",
      roots: packages.map(({ dir }) => dir),
      skipped: unreadable.map((root) => ({
        root,
        reason: "pubspec_unreadable" as const,
      })),
      runIn: (root) => ({ dir: root }),
      argv: (_, shard) => [
        ...SCIP_INDEXER_ARGV.dart,
        SCIP_INDEXER_OUTPUT_FLAG.dart as string,
        shard,
      ],
      // A package that scip_dart cannot index with the packages of the
      // checkout only: it exits with an error. A start failure, a shard
      // error and a memory-fit failure stay failures.
      skipReason: (error) =>
        !isMemoryFitFailure(error) &&
        /failed with exit code/.test(errorMessage(error))
          ? "index_failed"
          : undefined,
    })
  } finally {
    await cleanup()
  }
}

/**
 * Run scip-go once for each Go module (`findGoRuns`), so that the memory of a
 * run is that of one module. A module that a `go.work` uses runs from the
 * `go.work` folder with the pattern of the module, so that it sees the other
 * modules of the workspace. A module that no `go.work` uses runs from its own
 * folder and reads no `go.work`. A checkout with no module is a clean skip.
 * scip-go has no heap flag, so a module stops as a memory-fit failure above
 * the memory of one SCIP indexer.
 *
 * One run for all modules does not fit: on kubernetes it needed 4981 MB.
 */
async function runGoIndexer(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<ScipRunResult> {
  const runs = await findGoRuns(input.checkoutPath)
  if (runs.length === 0) {
    skipIndexer({ indexerId: "go" }, "no_module")
    await writeEmptyShard(input.shardPath)
    return { skipped: "no_module" }
  }
  const workspaceOf = new Map(runs.map((run) => [run.module, run.workspace]))
  const runDir = (module: string) => workspaceOf.get(module) ?? module
  return runRootIndexer({
    ...input,
    indexerId: "go",
    roots: runs.map(({ module }) => module),
    rssLimitMb: indexerProcessMemoryMb(),
    runIn: (module) => {
      const workspace = workspaceOf.get(module)
      return {
        dir: runDir(module),
        env: {
          GOWORK:
            workspace === undefined
              ? "off"
              : join(input.checkoutPath, workspace, "go.work"),
        },
      }
    },
    argv: (module, shard) => {
      const pattern = posix.relative(runDir(module), module)
      return [
        ...SCIP_INDEXER_ARGV.go,
        ...(pattern ? [`./${pattern}/...`] : []),
        "--output",
        shard,
      ]
    },
  })
}

type RootOutcome =
  | { status: "indexed"; withoutDependencies: boolean }
  | { status: "skipped"; reason: SkipReason; error: unknown }
  | { status: "failed"; error: unknown }

/**
 * Index each root (a checkout-relative folder, `""` for the checkout root,
 * or a build file when `runIn` gives its folder) in its own indexer process,
 * then merge the shards with the folder as the path prefix. A root that fails gives an `issue`, and the other roots
 * continue; when all roots fail, the run fails. A root with a `skipReason`
 * (or in `skipped`) is a skip, and its gap (`skipGap`) goes into the `issue`
 * too. When no root indexed and none failed, the shard is empty.
 * A root whose first run does not fit in memory runs again with
 * `withoutDependenciesArgv`, when the indexer has one; then the roots event
 * counts it in `withoutDependencies` and `rootsWithoutDependencies`.
 */
async function runRootIndexer(input: {
  indexerId: ScipIndexerId
  orgId: string
  repoId: string
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
  roots: readonly string[]
  /** Roots whose build file does not parse: failures. */
  unreadable?: ReadonlyArray<{ root: string; error: unknown }>
  /** Roots that skip before a run, with the reason of each. */
  skipped?: ReadonlyArray<{ root: string; reason: SkipReason }>
  /**
   * The checkout-relative folder that the process of a root runs in, and that
   * the paths of its shard are relative to, and the env of the process. By
   * default, the process runs in the checkout root, and the paths are
   * relative to the root.
   */
  runIn?: (root: string) => {
    dir: string
    env?: Record<string, string | undefined>
  }
  rssLimitMb?: number
  argv: (root: string, shard: string) => string[]
  /** The files that the broker wrote beside the shard for the job to read. */
  inputs?: string[]
  /**
   * The command of a second run without the dependencies of the root, when
   * its first run does not fit in memory. Its index has less detail, but the
   * root is indexed.
   */
  withoutDependenciesArgv?: (root: string, shard: string) => string[]
  skipReason?: (error: unknown) => SkipReason | undefined
}): Promise<ScipRunResult> {
  const shards: string[] = []
  const failed = [...(input.unreadable ?? [])]
  let skippedCount = 0
  // The skipped roots with a gap (`skipGap`), each with its cause.
  const gaps: { root: string; gap: ScipGap }[] = []
  const skips: { root: string; reason: SkipReason }[] = []
  const skip = (root: string, reason: SkipReason, error?: unknown) => {
    skippedCount += 1
    skips.push({ root, reason })
    skipIndexer({ indexerId: input.indexerId, root }, reason, error)
    const gap = skipGap(reason, error)
    if (gap) gaps.push({ root, gap })
  }
  const rootsWithoutDependencies: string[] = []
  await rm(input.shardPath, { force: true })
  try {
    for (const { root, reason } of input.skipped ?? []) skip(root, reason)
    for (const root of input.roots) {
      const shard = join(
        dirname(input.shardPath),
        `.${basename(input.shardPath)}.${randomUUID()}.tmp`,
      )
      const outcome = await indexRoot({ ...input, root, shard })
      if (outcome.status === "indexed") {
        shards.push(shard)
        if (outcome.withoutDependencies) rootsWithoutDependencies.push(root)
      } else if (outcome.status === "failed")
        failed.push({ root, error: outcome.error })
      else skip(root, outcome.reason, outcome.error)
    }
    for (const { root, error } of failed) {
      tryEmitIndexEvent(
        `codesearch.index.scip.${input.indexerId}_root_failed`,
        {
          root: root || ".",
          error: errorMessage(error),
        },
      )
    }
    const total =
      input.roots.length +
      (input.unreadable?.length ?? 0) +
      (input.skipped?.length ?? 0)
    tryEmitIndexEvent(`codesearch.index.scip.${input.indexerId}_roots`, {
      roots: total,
      indexed: shards.length,
      skipped: skippedCount,
      ...(input.withoutDependenciesArgv
        ? {
            withoutDependencies: rootsWithoutDependencies.length,
            rootsWithoutDependencies: rootsWithoutDependencies.map(
              (root) => root || ".",
            ),
          }
        : {}),
      failed: failed.length,
      failedRoots: failed.map(({ root }) => root || "."),
    })

    if (shards.length === 0 && failed[0]) throw failed[0].error
    if (shards.length === 0) await writeEmptyShard(input.shardPath)
    // One shard moves into place, so that the service does not read it.
    else if (shards.length === 1)
      await rename(shards[0] as string, input.shardPath)
    else {
      const merged = await mergeScipShardFiles(shards, input.shardPath, {
        dedupe: true,
      })
      emitDroppedEntries(input.indexerId, merged.droppedEntries)
      await verifyShard(input.indexerId, input.shardPath)
    }
    // In the order of the root names, not of the folder walk of the host, so
    // that the issue text is the same on each host.
    const byRoot = (a: { root: string }, b: { root: string }) =>
      a.root < b.root ? -1 : a.root > b.root ? 1 : 0
    const skipped =
      shards.length === 0 ? [...skips].sort(byRoot)[0]?.reason : undefined
    const missing = [...failed, ...gaps].map(({ root }) => root || ".").sort()
    if (missing.length === 0) return skipped ? { skipped } : {}
    return {
      issue: recordIssue(
        input.indexerId,
        {
          kind: "incomplete",
          missing: missing.length,
          total,
          timedOut: 0,
          gaps: [...new Set([...gaps].sort(byRoot).map(({ gap }) => gap))],
        },
        missing,
      ),
      ...(skipped ? { skipped } : {}),
    }
  } catch (error) {
    await removeFileBestEffort(input.shardPath)
    throw error
  } finally {
    await Promise.all(shards.map(removeFileBestEffort))
  }
}

async function indexRoot(
  input: Parameters<typeof runRootIndexer>[0] & { root: string; shard: string },
): Promise<RootOutcome> {
  return trace
    .getTracer("codesearch")
    .startActiveSpan(
      `scip.${input.indexerId}.root`,
      { attributes: { "scip.project": input.root || "." } },
      async (span): Promise<RootOutcome> => {
        const run = input.runIn?.(input.root)
        const prefix = run ? run.dir : input.root
        let withoutDependencies = false
        const runProcess = (argv: string[]) =>
          runIndexerProcess({
            indexerId: input.indexerId,
            orgId: input.orgId,
            repoId: input.repoId,
            checkoutPath: join(input.checkoutPath, run?.dir ?? ""),
            env: { ...input.env, ...run?.env },
            rssLimitMb: input.rssLimitMb,
            argv,
            outputs: [input.shard],
            inputs: input.inputs,
          })
        try {
          try {
            await runProcess(input.argv(input.root, input.shard))
          } catch (error) {
            if (!input.withoutDependenciesArgv || !isMemoryFitFailure(error))
              throw error
            span.setAttribute("scip.without_dependencies", true)
            await removeFileBestEffort(input.shard)
            await runProcess(
              input.withoutDependenciesArgv(input.root, input.shard),
            )
            withoutDependencies = true
          }
          await verifyShard(input.indexerId, input.shard)
          if (prefix !== "") {
            const prefixed = prefixScipDocumentPaths(
              await readJobOutputFile(input.shard, SCIP_LIMITS.fileBytes),
              prefix,
            )
            // Never read or write through a symlink at the output.
            await replaceCheckoutFile(
              dirname(input.shard),
              basename(input.shard),
              prefixed.bytes,
            )
            emitDroppedEntries(input.indexerId, prefixed.droppedEntries)
          }
          span.setAttribute("scip.outcome", "indexed")
          return { status: "indexed", withoutDependencies }
        } catch (error) {
          await removeFileBestEffort(input.shard)
          const reason =
            error instanceof ScipJobTimeoutError
              ? "timeout"
              : input.skipReason?.(error)
          if (reason) {
            span.setAttribute("scip.outcome", "skipped")
            return { status: "skipped", reason, error }
          }
          const message = errorMessage(error)
          span.setAttribute("scip.outcome", "failed")
          span.recordException(error instanceof Error ? error : message)
          span.setStatus({ code: SpanStatusCode.ERROR, message })
          return { status: "failed", error }
        } finally {
          span.end()
        }
      },
    )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** TypeScript config diagnostics (`error TS6053: File '…' not found`, …). */
function hasConfigDiagnostics(error: unknown): boolean {
  return /error TS\d+/.test(errorMessage(error))
}
