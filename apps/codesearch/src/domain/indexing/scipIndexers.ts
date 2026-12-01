import { randomUUID } from "node:crypto"
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"

import { type Span, SpanStatusCode, trace } from "@opentelemetry/api"

import { INDEXER_CACHE_DIR } from "../../config/paths.js"
import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import {
  mergeScipShardFiles,
  prefixScipDocumentPaths,
} from "../graph/scipProto.js"
import { getIndexerProcessConcurrency } from "./capacityEnv.js"
import { findCargoRoots } from "./cargoRoots.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import {
  boundIndexerCache,
  indexerCacheEnv,
  withIndexerRunDir,
} from "./indexerCache.js"
import { withIndexerGoLimits } from "./indexerChildEnv.js"
import { withScipIndexerSlot } from "./indexerProcessSemaphore.js"
import {
  CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY,
  errorFromIndexerExit,
} from "./memoryFitError.js"
import { watchProcessRss } from "./processRss.js"
import { INDEX_CHILD_LOG_TAIL_BYTES, readStreamTail } from "./streamTail.js"
import {
  prepareTypeScriptWorkspace,
  scanTypeScriptWorkspace,
} from "./typeScriptProjects.js"

/**
 * Direct upstream SCIP indexer CLIs. These commands run from the checkout root.
 *
 * - Go, Python, Java, Clang, Ruby, and .NET are the scip-code / Sourcegraph
 *   indexers.
 * - TypeScript uses scip-tsrs (packages/scip-tsrs, ADR-077). A project with
 *   `.svelte` files uses scip-typescript (`indexTypeScriptProject`).
 * - Rust uses rust-analyzer's built-in `scip` command.
 * - Dart, PHP, and Debian use the executables published by scip-dart,
 *   scip-php, and debian-lsp respectively.
 *
 * scip-clang has no `index` subcommand and requires a compilation database.
 * rust-analyzer and debian-lsp require an explicit source-root argument:
 * debian-lsp gets `.`, and rust-analyzer gets each Cargo workspace root.
 */
export const SCIP_INDEXER_ARGV: Readonly<
  Record<ScipIndexerId, readonly string[]>
> = {
  go: ["scip-go"],
  typescript: ["scip-tsrs", "index"],
  python: ["scip-python", "index", "."],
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
  dotnet: ["scip-dotnet", "index"],
  dart: ["scip_dart"],
  php: ["scip-php"],
  debian: ["debian-lsp", "scip", "."],
}

export const SCIP_INDEXER_OUTPUT_FLAG: Readonly<
  Record<ScipIndexerId, string | null>
> = {
  go: "--output",
  typescript: "--output",
  python: "--output",
  java: "--output",
  rust: "--output",
  clang: "--index-output-path",
  ruby: "--index-file",
  dotnet: "--output",
  dart: "--output",
  php: null,
  debian: "-o",
}

const checkoutMutexes = new Map<string, Promise<void>>()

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
    await copyFile(generatedPath, shardPath)
    await rm(generatedPath)
  }
}

async function withCheckoutMutex<Result>(
  checkoutPath: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const key = resolve(checkoutPath)
  const previous = checkoutMutexes.get(key) ?? Promise.resolve()
  let release: () => void = () => undefined
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent
  })
  const tail = previous.then(() => current)
  checkoutMutexes.set(key, tail)

  await previous
  try {
    return await operation()
  } finally {
    release()
    if (checkoutMutexes.get(key) === tail) {
      checkoutMutexes.delete(key)
    }
  }
}

async function runIndexerProcess(input: {
  indexerId: ScipIndexerId
  checkoutPath: string
  argv: string[]
  env?: Record<string, string | undefined>
  /** Node heap for Node-based indexers; set after the env allowlist. */
  heapMb?: number
  /** Stop the process as a memory-fit failure above this RSS. */
  rssLimitMb?: number
}): Promise<void> {
  await withScipIndexerSlot(async () => {
    await boundIndexerCacheBestEffort()
    await withIndexerRunDir(INDEXER_CACHE_DIR, (tempDir) =>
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
            await runIndexerSubprocess({ ...input, tempDir }, span)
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
 * Empty the indexer caches above 20 GB, before an indexer starts. A failed
 * check does not stop the index run.
 */
async function boundIndexerCacheBestEffort(): Promise<void> {
  try {
    const { bytes, emptied } = await boundIndexerCache(
      INDEXER_CACHE_DIR,
      20 * 1024 ** 3,
    )
    if (emptied) {
      tryEmitIndexEvent("codesearch.index.scip.indexer_cache_emptied", {
        bytes,
      })
    }
  } catch (error) {
    tryEmitIndexEvent("codesearch.index.scip.indexer_cache_bound_failed", {
      error: errorMessage(error),
    })
  }
}

async function runIndexerSubprocess(
  input: Parameters<typeof runIndexerProcess>[0] & { tempDir: string },
  span: Span,
): Promise<void> {
  const subprocess = (() => {
    try {
      return Bun.spawn(input.argv, {
        cwd: input.checkoutPath,
        env: {
          ...withIndexerGoLimits(input.env),
          ...indexerCacheEnv(INDEXER_CACHE_DIR, input.tempDir),
          ...(input.heapMb
            ? { NODE_OPTIONS: `--max-old-space-size=${input.heapMb}` }
            : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
    } catch (error) {
      throw new Error(
        `SCIP indexer "${input.indexerId}" failed to start (${input.argv.join(" ")}): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      )
    }
  })()

  const startMs = Date.now()
  const pid = subprocess.pid
  const heartbeatTimer = setInterval(() => {
    tryEmitIndexEvent("codesearch.index.phase.heartbeat", {
      indexerId: input.indexerId,
      elapsedMs: Date.now() - startMs,
      pid,
    })
  }, 30_000)
  let overLimit = false
  const stopRssWatch =
    input.rssLimitMb === undefined
      ? undefined
      : watchProcessRss(pid, input.rssLimitMb, () => {
          overLimit = true
          subprocess.kill("SIGKILL")
        })

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamTail(subprocess.stdout, INDEX_CHILD_LOG_TAIL_BYTES),
      readStreamTail(subprocess.stderr, INDEX_CHILD_LOG_TAIL_BYTES),
      subprocess.exited,
    ])
    span.setAttribute("process.exit.code", exitCode)
    // Record the peak memory and the CPU time of the indexer for the
    // ingestion profile. Bun gives no usage before the process exits, and it
    // gives the CPU time as a bigint, but its type is number.
    const usage = subprocess.resourceUsage()
    if (usage)
      span.setAttributes({
        "scip.process.max_rss_mb": Math.round(usage.maxRSS / 1024 / 1024),
        "scip.process.cpu_ms": Math.round(Number(usage.cpuTime.total) / 1000),
      })

    if (overLimit) {
      tryEmitIndexEvent("codesearch.index.memory_exceeded", {
        indexerId: input.indexerId,
        rssLimitMb: input.rssLimitMb,
      })
      throw new Error(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
    }
    // scip-ruby (Sorbet) exits with 100 at the end of a full run that found
    // errors in the code, for example a gemspec version that it cannot read.
    // It still writes the full index (the last argument). A critical error
    // exits with 10. Exit 100 with no index fails with the stderr of Sorbet.
    const acceptedSorbetErrorExit =
      input.indexerId === "ruby" &&
      exitCode === 100 &&
      (await stat(input.argv.at(-1) as string).then(
        (shard) => shard.size > 0,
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
  } finally {
    clearInterval(heartbeatTimer)
    stopRssWatch?.()
  }
}

async function verifyShard(
  indexerId: ScipIndexerId,
  shardPath: string,
): Promise<void> {
  let shardStat: Awaited<ReturnType<typeof stat>>
  try {
    shardStat = await stat(shardPath)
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
 * Run one SCIP indexer fail-closed and write its index to the requested shard.
 * Indexers with output flags write there directly. A checkout-scoped mutex
 * serializes indexers that can only write `index.scip`. TypeScript returns
 * an `issue` when only some of its projects could be indexed.
 */
export async function runScipIndexer(input: {
  indexerId: ScipIndexerId
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<{ issue?: string }> {
  const shardPath = resolve(input.shardPath)
  const outputFlag = SCIP_INDEXER_OUTPUT_FLAG[input.indexerId]

  // Join the checkout queue before any await, so runs on one checkout start
  // in the order they were requested.
  if (input.indexerId === "typescript") {
    return withCheckoutMutex(input.checkoutPath, async () => {
      await mkdir(dirname(shardPath), { recursive: true })
      return runTypeScriptIndexer({ ...input, shardPath })
    })
  }
  if (input.indexerId === "rust") {
    await mkdir(dirname(shardPath), { recursive: true })
    return runRustIndexer({ ...input, shardPath })
  }

  if (outputFlag) {
    await mkdir(dirname(shardPath), { recursive: true })
    const argv = [...SCIP_INDEXER_ARGV[input.indexerId], outputFlag, shardPath]
    await rm(shardPath, { force: true })
    try {
      await runIndexerProcess({
        ...input,
        argv,
        ...(input.indexerId === "python"
          ? { heapMb: nodeIndexerHeapMb() }
          : {}),
      })
      await verifyShard(input.indexerId, shardPath)
    } catch (error) {
      await removeFileBestEffort(shardPath)
      throw error
    }
    return {}
  }

  await withCheckoutMutex(input.checkoutPath, async () => {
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
        argv: [...SCIP_INDEXER_ARGV[input.indexerId]],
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
  })
  return {}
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
 * The V8 heap of a Node-based indexer (scip-python, and scip-typescript for
 * a Svelte project): the process memory less 256 MB outside the heap (it was
 * about 170 MB). In a 6 GiB container with two slots, the heap is 2995 MB.
 * With no memory limit, the heap is 4096 MB. The heap is never less than
 * 512 MB.
 */
function nodeIndexerHeapMb(): number {
  const memoryMb = indexerProcessMemoryMb()
  if (memoryMb === undefined) return 4096
  return Math.max(512, Math.min(8192, memoryMb - 256))
}

type ProjectOutcome =
  | { status: "indexed"; shard: string }
  | { status: "empty" }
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
 * - Some projects failing yields an `issue` for the repository status.
 * - All failing throws, except in a repository that only has nested configs
 *   and no workspace (e.g. a docs site inside a Go repo): there TypeScript is
 *   incidental, so the run soft-skips with an empty shard.
 */
async function runTypeScriptIndexer(input: {
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<{ issue?: string }> {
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
    const incidental =
      !workspace.monorepo &&
      !workspace.projects.some((project) => project.dir === "")
    tryEmitIndexEvent("codesearch.index.scip.typescript_projects", {
      projects: workspace.projects.length,
      indexed: shards.length,
      empty: outcomes.length - shards.length - failed.length,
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
      return {}
    }
    const [onlyShard] = shards
    if (shards.length === 1 && onlyShard) {
      await rename(onlyShard, input.shardPath)
    } else {
      await mergeScipShardFiles(shards, input.shardPath, { dedupe: true })
    }
    await verifyShard("typescript", input.shardPath)
    if (failed.length === 0) return {}
    const names = failed.slice(0, 3).map(({ dir }) => dir || ".")
    const more = failed.length > 3 ? ` and ${failed.length - 3} more` : ""
    return {
      issue: `TypeScript code intelligence is incomplete: ${failed.length} of ${workspace.projects.length} projects could not be indexed (${names.join(", ")}${more})`,
    }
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
          checkoutPath: input.checkoutPath,
          env: input.env,
          heapMb,
          rssLimitMb,
          argv: [...argv, "--output", shard, input.configPath],
        })
        await verifyShard("typescript", shard)
        span.setAttribute("scip.outcome", "indexed")
        return { status: "indexed", shard }
      } catch (error) {
        await removeFileBestEffort(shard)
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
 * Index each Cargo workspace root (`findCargoRoots`) in its own
 * rust-analyzer process, then merge the shards. A root that fails (also a
 * root that does not fit in memory) or a `Cargo.toml` that does not parse
 * gives an `issue`, and the other roots continue. When all roots fail, the
 * run fails.
 *
 * The config file turns off build scripts and proc-macro expansion: the
 * `scip` command needs the override command for this, and the two `enable`
 * settings are for a rust-analyzer that reads them (CTX-1861). The image env
 * pins the Rust toolchain and the compiler. The real-indexer test proves both.
 */
async function runRustIndexer(input: {
  checkoutPath: string
  shardPath: string
  env?: Record<string, string | undefined>
}): Promise<{ issue?: string }> {
  const { roots, unreadable } = await findCargoRoots(input.checkoutPath)
  const shards: string[] = []
  const failed: Array<{ root: string; error: unknown }> = unreadable.map(
    (root) => ({ root, error: new Error("Cargo.toml does not parse") }),
  )
  const configPath = join(
    dirname(input.shardPath),
    `.rust-analyzer.${randomUUID()}.json`,
  )
  await rm(input.shardPath, { force: true })
  try {
    await writeFile(
      configPath,
      JSON.stringify({
        cargo: {
          buildScripts: { enable: false, overrideCommand: ["/usr/bin/true"] },
        },
        procMacro: { enable: false },
      }),
    )
    for (const root of roots) {
      const shard = join(
        dirname(input.shardPath),
        `.${basename(input.shardPath)}.${randomUUID()}.tmp`,
      )
      const outcome = await indexCargoRoot({
        ...input,
        root,
        shard,
        configPath,
      })
      if (outcome.status === "indexed") shards.push(shard)
      else failed.push({ root, error: outcome.error })
    }
    for (const { root, error } of failed) {
      tryEmitIndexEvent("codesearch.index.scip.rust_root_failed", {
        root: root || ".",
        error: errorMessage(error),
      })
    }
    const total = roots.length + unreadable.length
    tryEmitIndexEvent("codesearch.index.scip.rust_roots", {
      roots: total,
      indexed: shards.length,
      failed: failed.length,
      failedRoots: failed.map(({ root }) => root || "."),
    })

    if (shards.length === 0 && failed[0]) throw failed[0].error
    if (shards.length === 0) {
      // An Index holding only empty metadata: valid, and not a 0-byte file.
      await writeFile(input.shardPath, new Uint8Array([0x0a, 0x00]))
      return {}
    }
    await mergeScipShardFiles(shards, input.shardPath, { dedupe: true })
    await verifyShard("rust", input.shardPath)
    if (failed.length === 0) return {}
    const names = failed.slice(0, 3).map(({ root }) => root || ".")
    const more = failed.length > 3 ? ` and ${failed.length - 3} more` : ""
    return {
      issue: `Rust code intelligence is incomplete: ${failed.length} of ${total} Cargo workspace roots could not be indexed (${names.join(", ")}${more})`,
    }
  } catch (error) {
    await removeFileBestEffort(input.shardPath)
    throw error
  } finally {
    await Promise.all([...shards, configPath].map(removeFileBestEffort))
  }
}

type RootOutcome = { status: "indexed" } | { status: "failed"; error: unknown }

/**
 * Index one Cargo workspace root. rust-analyzer has no heap flag, so the
 * process stops as a memory-fit failure above the memory of one SCIP indexer.
 */
async function indexCargoRoot(input: {
  checkoutPath: string
  env?: Record<string, string | undefined>
  root: string
  shard: string
  configPath: string
}): Promise<RootOutcome> {
  return trace
    .getTracer("codesearch")
    .startActiveSpan(
      "scip.rust.root",
      { attributes: { "scip.project": input.root || "." } },
      async (span): Promise<RootOutcome> => {
        try {
          await runIndexerProcess({
            indexerId: "rust",
            checkoutPath: input.checkoutPath,
            env: input.env,
            rssLimitMb: indexerProcessMemoryMb(),
            argv: [
              ...SCIP_INDEXER_ARGV.rust,
              // `./` so that a folder name is never read as a flag.
              `./${input.root}`,
              "--output",
              input.shard,
              "--config-path",
              input.configPath,
            ],
          })
          await verifyShard("rust", input.shard)
          if (input.root !== "") {
            await writeFile(
              input.shard,
              prefixScipDocumentPaths(await readFile(input.shard), input.root),
            )
          }
          span.setAttribute("scip.outcome", "indexed")
          return { status: "indexed" }
        } catch (error) {
          const message = errorMessage(error)
          span.setAttribute("scip.outcome", "failed")
          span.recordException(error instanceof Error ? error : message)
          span.setStatus({ code: SpanStatusCode.ERROR, message })
          await removeFileBestEffort(input.shard)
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
