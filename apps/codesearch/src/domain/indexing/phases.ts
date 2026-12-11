import { randomUUID } from "node:crypto"
import {
  chown,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import { and, eq } from "drizzle-orm"
import { z } from "zod"

import type { CheckedPlainGitRemote } from "../../../../../shared/plain-git.js"
import {
  repositoryJobsDir,
  ZOEKT_INDEX_DIR,
  zoektStagingDirFromIndexDir,
} from "../../config/paths.js"
import {
  assertNotInOrgDbContext,
  type Db,
  withOrgDbContext,
} from "../../db/client.js"
import { repositoryCheckouts } from "../../db/schema.js"
import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import { spawnBroker } from "../../utils/brokerSpawn.js"
import {
  brokerGitEnv,
  type GitRemote,
  withRepositoryGitRemote,
} from "../../utils/git.js"
import { keyedMutex } from "../../utils/keyedMutex.js"
import {
  assertScipIndex,
  encodeScipIndex,
  mergeScipShardFiles,
  SCIP_LIMITS,
} from "../graph/scipProto.js"
import type { IndexingStepKey } from "../indexingSteps.js"
import { trySetRepositoryIndexingStep } from "../indexingSteps.js"
import {
  INDEX_RUN_MS,
  indexSandboxTarget,
  onIndexSandboxPath,
} from "../indexSandbox/indexPath.js"
import {
  IndexRunFailedError,
  type IndexSandboxTarget,
  runIndexSandbox,
} from "../indexSandbox/indexRun.js"
import {
  indexRunDir,
  readJobOutputFile,
  scipLangShardPath,
} from "../repositories/paths.js"
import { resolveRepositoryRef } from "../repositories/resolveRef.js"
import { prepareRepositoryScope } from "../repositories/scopeLayout.js"
import {
  ensureCheckoutWorktree,
  withSharedClone,
  worktreeGitDir,
} from "../repositories/worktrees.js"
import { startSandboxJob } from "../sandbox/checkoutSandbox.js"
import { moveOutputsBack } from "../sandbox/jobOutputs.js"
import { uploadScipIndex, withScipLock } from "../store/scipStore.js"
import {
  publishArtifact,
  type StoreAddress,
  writableShardStore,
} from "../store/shardStore.js"
import {
  evictColdShards,
  installStagedShards,
  markShardsUploaded,
  type ZoektRepo,
} from "../zoekt/pinManager.js"
import { checkStagedShards } from "../zoekt/shardMetadata.js"
import { zoektIndexArgv } from "../zoekt/zoektIndex.js"
import { childArgv } from "./childArgv.js"
import { detectLanguages, type ScipIndexerId } from "./detectLanguages.js"
import { removeTree } from "./indexerCache.js"
import { indexerChildEnv } from "./indexerChildEnv.js"
import {
  withGitNetworkCommand,
  withIndexerProcessSlot,
  withSandboxJob,
} from "./indexerProcessSemaphore.js"
import { withJobHeartbeat } from "./jobHeartbeat.js"
import { errorFromIndexerExit } from "./memoryFitError.js"
import {
  runScipIndexer,
  scipFailureText,
  scipIssueText,
  writeEmptyShard,
} from "./scipIndexers.js"
import { selectTouchedScipIndexers } from "./scipTouchedLanguages.js"

export type IndexPhaseRepoContext = {
  db: Db
  orgId: string
  repoId: string
  repoGitUrl: string
  checkoutKey: string
  /** The worktree of this checkout key (`checkouts/<checkoutFolderName(key)>`). */
  clonePath: string
  /** The one shared bare clone of the repository (`repoSharedClonePath`). */
  sharedClonePath: string
  scipIndexPath: string
  zoektRepoId: number
  zoektName: string
  repoName: string
  repoUrl: string
  githubToken?: string
  /**
   * The plain git remote that the backend checked, for a repository with no
   * GitHub token (CTX-815). Codesearch reads that repository only through
   * it, never through `repoGitUrl`.
   */
  plainGit?: CheckedPlainGitRemote
}

type CloneCheckoutResult = {
  targetHash: string
  ingestMode: "full" | "partial"
  changedPaths: string[]
  deletedPaths: string[]
  renames: { from: string; to: string }[]
}

type DetectLanguagesResult = {
  detectedLanguages: string[]
  languagesToIndex: string[]
}

type WriteStep = (
  key: IndexingStepKey,
  scipLanguages?: string[],
) => Promise<void>

async function withPhase<T>(phase: string, fn: () => Promise<T>): Promise<T> {
  assertNotInOrgDbContext()
  const startMs = Date.now()
  tryEmitIndexEvent("codesearch.index.phase.start", { phase })
  try {
    const result = await fn()
    tryEmitIndexEvent("codesearch.index.phase.end", {
      phase,
      durationMs: Date.now() - startMs,
    })
    return result
  } catch (error) {
    tryEmitIndexEvent("codesearch.index.phase.end", {
      phase,
      durationMs: Date.now() - startMs,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function runCommand(
  cmd: string[],
  options?: {
    cwd?: string
    env?: Record<string, string | undefined>
    /** The time and size limits of a plain git command (CTX-815). */
    limits?: GitRemote["limits"]
    /** Stops the command when its caller is gone ({@link GitRemote}). */
    signal?: AbortSignal
  },
): Promise<void> {
  const limits = options?.limits
  const signal = options?.signal
  signal?.throwIfAborted()
  // `ulimit -f` counts 512-byte blocks; `exec` leaves one process. Each
  // file that git writes (the pack, a checkout file) stays below the limit:
  // git then dies of SIGXFSZ.
  const subprocess = spawnBroker(
    limits
      ? [
          "sh",
          "-c",
          'ulimit -f "$0" && exec "$@"',
          String(Math.ceil(limits.maxFileBytes / 512)),
          ...cmd,
        ]
      : cmd,
    {
      cwd: options?.cwd,
      env: options?.env,
      stdout: "pipe",
      stderr: "pipe",
      // With a time limit or a signal, git and its helpers get their own
      // process group, so the kill stops each of them.
      detached: limits !== undefined || signal !== undefined,
    },
  )
  const kill = () => {
    try {
      process.kill(-subprocess.pid, "SIGKILL")
    } catch {
      subprocess.kill("SIGKILL")
    }
  }
  let timedOut = false
  const killTimer = limits
    ? setTimeout(() => {
        timedOut = true
        kill()
      }, limits.timeoutMs)
    : undefined
  signal?.addEventListener("abort", kill, { once: true })

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ])
    signal?.throwIfAborted()
    if (timedOut)
      throw new Error(
        `${cmd[0]} ${cmd[1] ?? ""} did not finish in ${limits?.timeoutMs} ms, so it was stopped`,
      )
    if (exitCode !== 0) {
      if (exitCode === 137) {
        tryEmitIndexEvent("codesearch.index.memory_exceeded", {
          cmd: cmd[0],
          exitCode,
        })
      }
      throw errorFromIndexerExit({
        exitCode,
        stderr,
        stdout,
        headline: `Command failed with exit code ${exitCode}`,
      })
    }
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer)
    signal?.removeEventListener("abort", kill)
  }
}

async function runCommandOutput(
  cmd: string[],
  options?: {
    cwd?: string
    env?: Record<string, string | undefined>
  },
): Promise<string> {
  const subprocess = spawnBroker(cmd, {
    cwd: options?.cwd,
    env: options?.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      [
        `Command failed with exit code ${exitCode}`,
        stderr.trim() ? `stderr: ${stderr.trim()}` : "",
        stdout.trim() ? `stdout: ${stdout.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
  }
  return stdout
}

/**
 * Fails when the cache volume has less than 5 GB of free disk. One ingestion
 * peak (a fetch, a checkout, its Zoekt shards, and its SCIP files) uses up to
 * about 7 GB.
 */
async function assertFreeDiskSpace(path: string): Promise<void> {
  const minFreeBytes = 5 * 1024 ** 3
  const fs = await statfs(path)
  const free = fs.bavail * fs.bsize
  if (free >= minFreeBytes) return
  const gb = (bytes: number) => (bytes / 1e9).toFixed(1)
  throw new Error(
    `Codesearch has only ${gb(free)} GB of free disk space, and an ingestion needs at least ${gb(minFreeBytes)} GB. ` +
      "To fix it, make the codesearch volume larger, or wait for the hourly checkout cleanup. Then run the ingestion again.",
  )
}

/**
 * Makes or updates the one shared bare clone of the repository. Only this
 * clone fetches; the checkouts are its worktrees. Call it inside
 * `withSharedClone`.
 */
async function ensureSharedClone(params: {
  remote: GitRemote
  sharedPath: string
}): Promise<void> {
  const { remote } = params
  await mkdir(dirname(params.sharedPath), { recursive: true })
  await assertFreeDiskSpace(dirname(params.sharedPath))
  if (await pathExists(join(params.sharedPath, "HEAD"))) {
    // Use the plain remote URL; the credential comes per command. The URL
    // is in argv, so this runs as a network command (decision 7).
    await withGitNetworkCommand(() =>
      runCommand(["git", "remote", "set-url", "origin", remote.url], {
        cwd: params.sharedPath,
        env: brokerGitEnv({ gitDir: params.sharedPath }),
      }),
    )
    return
  }
  await rm(params.sharedPath, { recursive: true, force: true })
  // The target is relative to the cwd: no tenant id in argv (decision 7).
  await withGitNetworkCommand(() =>
    runCommand(
      [
        "git",
        "clone",
        "--bare",
        "--depth",
        "1",
        "--no-recurse-submodules",
        "--",
        remote.url,
        basename(params.sharedPath),
      ],
      {
        cwd: dirname(params.sharedPath),
        env: brokerGitEnv({ remote }),
        limits: remote.limits,
        signal: remote.signal,
      },
    ),
  ).catch(async (error: unknown) => {
    // A killed clone leaves its HEAD and a part of its pack: remove them, so
    // that the next run does not take them for a clone.
    await rm(params.sharedPath, { recursive: true, force: true })
    throw error
  })
}

async function hasCommit(clonePath: string, ref: string): Promise<boolean> {
  try {
    await runCommand(["git", "rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: clonePath,
      env: brokerGitEnv({ gitDir: clonePath }),
    })
    return true
  } catch {
    return false
  }
}

/**
 * The commit of `refOrSha`, which a fetch adds when the clone does not have
 * it. `history`: the fetch has no depth, so it gets the commits down to the
 * commits that the clone has. Else it gets only the commit.
 */
async function ensureCommitInRepo(
  clonePath: string,
  refOrSha: string,
  remote: GitRemote,
  history: boolean,
): Promise<string> {
  const trimmed = refOrSha.trim()
  if (!(await hasCommit(clonePath, trimmed))) {
    await withGitNetworkCommand(() =>
      runCommand(
        [
          "git",
          "fetch",
          ...(history ? [] : ["--depth", "1"]),
          "origin",
          "--",
          trimmed,
        ],
        {
          cwd: clonePath,
          env: brokerGitEnv({ gitDir: clonePath, remote }),
          limits: remote.limits,
          signal: remote.signal,
        },
      ),
    )
    if (!(await hasCommit(clonePath, trimmed)))
      throw new Error(`The fetch did not give the commit ${trimmed}`)
  }
  const out = await runCommandOutput(["git", "rev-parse", trimmed], {
    cwd: clonePath,
    env: brokerGitEnv({ gitDir: clonePath }),
  })
  return out.trim()
}

async function resolveTargetCommitHash(params: {
  remote: GitRemote
  clonePath: string
  targetHash?: string
  history: boolean
}): Promise<string> {
  if (params.targetHash && params.targetHash.trim().length > 0) {
    return ensureCommitInRepo(
      params.clonePath,
      params.targetHash.trim(),
      params.remote,
      params.history,
    )
  }
  const { hash } = await resolveRepositoryRef({ remote: params.remote })
  return ensureCommitInRepo(
    params.clonePath,
    hash,
    params.remote,
    params.history,
  )
}

async function ensureMergeBaseAvailable(
  clonePath: string,
  fromSha: string,
  toSha: string,
  remote: GitRemote,
): Promise<void> {
  const maxIterations = 24
  for (let i = 0; i < maxIterations; i++) {
    // The loop below continues after a failed fetch, but not after a stop.
    remote.signal?.throwIfAborted()
    const subprocess = spawnBroker(["git", "merge-base", fromSha, toSha], {
      cwd: clonePath,
      env: brokerGitEnv({ gitDir: clonePath }),
      stdout: "pipe",
      stderr: "pipe",
    })
    const exitCode = await subprocess.exited
    if (exitCode === 0) return
    try {
      await withGitNetworkCommand(() =>
        runCommand(["git", "fetch", "origin", "--deepen", "256"], {
          cwd: clonePath,
          env: brokerGitEnv({ gitDir: clonePath, remote }),
          limits: remote.limits,
          signal: remote.signal,
        }),
      )
    } catch {
      // continue deepening / unshallow
    }
  }
  try {
    await withGitNetworkCommand(() =>
      runCommand(["git", "fetch", "origin", "--unshallow"], {
        cwd: clonePath,
        env: brokerGitEnv({ gitDir: clonePath, remote }),
        limits: remote.limits,
        signal: remote.signal,
      }),
    )
  } catch {
    // best-effort: some repos are not shallow
  }
}

async function isAncestor(
  clonePath: string,
  fromSha: string,
  toSha: string,
): Promise<boolean> {
  const subprocess = spawnBroker(
    ["git", "merge-base", "--is-ancestor", fromSha, toSha],
    {
      cwd: clonePath,
      env: brokerGitEnv({ gitDir: clonePath }),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const exitCode = await subprocess.exited
  if (exitCode === 0) return true
  if (exitCode === 1) return false
  const stderr = await new Response(subprocess.stderr).text()
  throw new Error(
    `git merge-base --is-ancestor failed: ${stderr.trim() || `exit ${exitCode}`}`,
  )
}

function parseNameStatus(diffOutput: string): {
  changedPaths: string[]
  deletedPaths: string[]
  renames: { from: string; to: string }[]
} {
  const changedPaths: string[] = []
  const deletedPaths = new Set<string>()
  const renames: { from: string; to: string }[] = []
  for (const line of diffOutput.split("\n")) {
    if (!line.trim()) continue
    const tabParts = line.split("\t")
    if (tabParts.length < 2) continue
    const status = tabParts[0]
    if (status === undefined) continue
    const paths = tabParts.slice(1)
    const kind = status[0]
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = paths[0]
      const to = paths[1]
      if (from !== undefined && to !== undefined) {
        renames.push({ from, to })
        changedPaths.push(to)
        deletedPaths.add(from)
      }
      continue
    }
    if (kind === "D") {
      const p = paths[0]
      if (p !== undefined) deletedPaths.add(p)
      continue
    }
    if (kind === "A" || kind === "M" || kind === "T" || kind === "U") {
      const p = paths[0]
      if (p !== undefined) changedPaths.push(p)
    }
  }
  return { changedPaths, deletedPaths: [...deletedPaths], renames }
}

async function diffRangeNameStatus(params: {
  clonePath: string
  fromSha: string
  toSha: string
}): Promise<string> {
  return runCommandOutput(
    [
      "git",
      "diff",
      "--name-status",
      "-M",
      `${params.fromSha}..${params.toSha}`,
    ],
    { cwd: params.clonePath, env: brokerGitEnv({ gitDir: params.clonePath }) },
  )
}

const zoektPublishLock = keyedMutex<string>()

async function indexRepository(params: {
  clonePath: string
  sharedClonePath: string
  zoektRepoId: number
  zoektName: string
  repoUrl: string
  address: StoreAddress
}): Promise<void> {
  const version = await readGitHead(params.sharedClonePath, params.clonePath)
  if (!version)
    throw new Error("Cannot index a repository without an immutable Git HEAD")
  const metadata = {
    ID: params.zoektRepoId,
    Name: params.zoektName,
    URL: params.repoUrl,
    Source: params.clonePath,
    Branches: [{ Name: "HEAD", Version: version }],
  }
  const repo = { zoektRepoId: params.zoektRepoId, zoektName: params.zoektName }
  const { orgId, repoId } = params.address
  const scopeGid = await prepareRepositoryScope(orgId, repoId)
  // `zoekt-index` runs in the checkout sandbox (ADR-079): it reads the
  // checkout and writes its shards to a job folder in the jobs folder of its
  // repository, which only the jobs of this repository can reach. The
  // metadata file is beside it, for them to read only. The Zoekt folders stay
  // closed to each job (decision 6).
  const jobDir = join(repositoryJobsDir(orgId, repoId), randomUUID())
  const metaPath = `${jobDir}.meta.json`
  // The broker copies the checked shards to a root folder on the cold
  // volume, so the install is a rename. The repository cache can be on
  // another volume (Docker Compose).
  const stagingDir = join(
    zoektStagingDirFromIndexDir(ZOEKT_INDEX_DIR),
    randomUUID(),
  )
  await mkdir(jobDir)
  try {
    await writeFile(metaPath, JSON.stringify(metadata), { mode: 0o640 })
    if (scopeGid !== undefined) await chown(metaPath, 0, scopeGid)
    // Index operations of one repository can overlap. One build, install,
    // upload and mark at a time for each Name keeps a publish from deleting
    // the generation of another, and marks only the shards that it uploaded.
    await zoektPublishLock.run(params.zoektName, async () => {
      // zoekt-index reads repository files: a job (ADR-079, decision 7).
      const result = await withSandboxJob(() =>
        withIndexerProcessSlot(() =>
          withJobHeartbeat("zoekt", () =>
            startSandboxJob({
              kind: "zoekt",
              orgId,
              scopeGid,
              read: [params.clonePath, metaPath],
              write: [jobDir],
              argv: childArgv(zoektIndexArgv(jobDir, metaPath), {
                ...params.address,
                cwd: params.clonePath,
              }),
              cwd: params.clonePath,
              env: indexerChildEnv(),
            }),
          ),
        ),
      )
      if (result.exitCode !== 0)
        throw errorFromIndexerExit({
          exitCode: result.exitCode,
          stderr: result.stderr,
          stdout: result.stdout,
          headline: `zoekt-index failed with exit code ${result.exitCode}`,
        })
      // The job wrote these files: check them, copy them (no symlink, hard
      // link or FIFO), and install them.
      await checkStagedShards(jobDir, repo)
      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      await moveOutputsBack(
        (await readdir(jobDir)).map((name) => ({
          jobPath: join(jobDir, name),
          realPath: join(stagingDir, name),
        })),
      )
      const shardPaths = await installStagedShards(repo, stagingDir)
      await uploadShards(repo, params.address, shardPaths)
    })
    // The disk grows only by index builds and fetches; each makes room after.
    void evictColdShards()
  } finally {
    await removeTree(jobDir)
    await rm(metaPath, { force: true })
    await rm(stagingDir, { recursive: true, force: true })
  }
}

/**
 * Uploads the new shards to the shard store, when one is set. A failed
 * upload does not fail the Zoekt phase: the shards stay on disk without a
 * local manifest copy, so eviction keeps them, and the next index uploads.
 */
async function uploadShards(
  repo: ZoektRepo,
  address: StoreAddress,
  shardPaths: readonly string[],
): Promise<void> {
  const store = writableShardStore()
  if (!store) return
  const startMs = Date.now()
  try {
    const manifest = await publishArtifact(store, address, shardPaths)
    const marked = await markShardsUploaded(repo, manifest)
    tryEmitIndexEvent("codesearch.index.zoekt.uploaded", {
      fileCount: manifest.files.length,
      bytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
      durationMs: Date.now() - startMs,
      marked,
    })
  } catch (error) {
    tryEmitIndexEvent("codesearch.index.zoekt.upload_failed", {
      durationMs: Date.now() - startMs,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * The commit of the checkout, from its worktree folder in the shared clone,
 * never from the `.git` file that a job can write (ADR-079, decision 4).
 */
async function readGitHead(
  sharedClonePath: string,
  checkoutPath: string,
): Promise<string | null> {
  const gitDir = await worktreeGitDir(sharedClonePath, checkoutPath)
  if (!gitDir) return null
  const subprocess = spawnBroker(["git", "rev-parse", "HEAD"], {
    cwd: checkoutPath,
    env: brokerGitEnv({ gitDir, workTree: checkoutPath }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = await new Response(subprocess.stdout).text()
  const exitCode = await subprocess.exited
  if (exitCode !== 0) return null
  const sha = stdout.trim()
  return sha.length > 0 ? sha : null
}

export async function discardScipShardFiles(
  shardPaths: readonly string[],
): Promise<void> {
  await Promise.all(
    shardPaths.map((shardPath) => rm(shardPath, { force: true })),
  )
}

export async function publishMergedScipIndex(input: {
  detectedLanguages: readonly string[]
  shardPaths: readonly string[]
  outputPath: string
  /**
   * Documents whose path is absolute, ends outside this checkout or has a
   * `.git` segment are dropped, and the index log counts them.
   */
  checkoutPath: string
}): Promise<{ shardCount: number }> {
  const valid: string[] = []
  for (const shardPath of input.shardPaths) {
    let bytes: Buffer
    try {
      // A job can put a symlink or a FIFO at its output: never follow one.
      bytes = await readJobOutputFile(shardPath, SCIP_LIMITS.fileBytes)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "ENOENT") {
        tryEmitIndexEvent("codesearch.index.scip.shard_skipped", {
          shardPath,
          reason: "missing",
        })
        continue
      }
      if (code !== "EFBIG" && code !== "ELOOP" && code !== "ENOTREG")
        throw error
      tryEmitIndexEvent("codesearch.index.scip.shard_skipped", {
        shardPath,
        reason: code === "EFBIG" ? "too_large" : "not_a_file",
      })
      await rm(shardPath, { force: true })
      continue
    }
    if (bytes.byteLength === 0) {
      tryEmitIndexEvent("codesearch.index.scip.shard_skipped", {
        shardPath,
        reason: "empty",
      })
      await rm(shardPath, { force: true })
      continue
    }
    try {
      assertScipIndex(bytes)
    } catch (error) {
      tryEmitIndexEvent("codesearch.index.scip.shard_skipped", {
        shardPath,
        reason: "malformed",
        error: error instanceof Error ? error.message : String(error),
      })
      await rm(shardPath, { force: true })
      continue
    }
    valid.push(shardPath)
  }
  if (valid.length === 0) {
    if (input.detectedLanguages.length === 0) {
      await writeMergedScipIndex([], input.outputPath, input.checkoutPath)
    } else {
      await rm(input.outputPath, { force: true })
    }
    return { shardCount: 0 }
  }
  const { droppedEntries } = await writeMergedScipIndex(
    valid,
    input.outputPath,
    input.checkoutPath,
  )
  if (droppedEntries > 0) {
    tryEmitIndexEvent("codesearch.index.scip.documents_dropped", {
      documents: droppedEntries,
    })
  }
  return { shardCount: valid.length }
}

export async function writeMergedScipIndex(
  shardPaths: readonly string[],
  outputPath: string,
  checkoutPath: string,
): Promise<{ droppedEntries: number }> {
  await mkdir(dirname(outputPath), { recursive: true })
  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`
  try {
    let result = { droppedEntries: 0 }
    if (shardPaths.length === 0) {
      await writeFile(
        temporaryPath,
        encodeScipIndex({ documents: [], externalSymbols: [] }),
      )
    } else {
      result = await mergeScipShardFiles(shardPaths, temporaryPath, {
        dedupe: false,
        checkoutPath,
      })
    }
    await rename(temporaryPath, outputPath)
    return result
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

function monotonicWriteStep(ctx: IndexPhaseRepoContext): WriteStep {
  // Immutable index artifacts have no authority to change canonical repository progress.
  // Their owning ingestion workflow publishes progress under its current request fence.
  if (ctx.checkoutKey !== "default") return async () => undefined
  const { db, orgId, repoId } = ctx
  return (key, scipLanguages) =>
    trySetRepositoryIndexingStep(db, orgId, repoId, key, scipLanguages, {
      monotonic: true,
    })
}

/**
 * Clones or fetches the target, computes the ingest diff, and checks the
 * target out. `signal` aborts when the caller is gone: each git network
 * command then stops (CTX-1985).
 */
export async function phaseCloneCheckout(
  ctx: IndexPhaseRepoContext,
  params: { targetHash?: string; fromHash?: string },
  signal?: AbortSignal,
): Promise<CloneCheckoutResult> {
  const writeStep = monotonicWriteStep(ctx)
  const repository = {
    gitUrl: ctx.repoGitUrl,
    githubToken: ctx.githubToken,
    plainGit: ctx.plainGit,
  }

  // `withRepositoryGitRemote` refuses a repository with no GitHub token and
  // no checked plain git remote before any git command. Fetches and worktree
  // changes of one shared clone run one at a time.
  return withRepositoryGitRemote(repository, (gitRemote) => {
    const remote = { ...gitRemote, signal }
    return withSharedClone(
      ctx.sharedClonePath,
      async () => {
        const shared = ctx.sharedClonePath
        // Close the folders of the repository to the jobs of other
        // repositories before git makes them (ADR-079, decision 6).
        await prepareRepositoryScope(ctx.orgId, ctx.repoId)
        await writeStep("cloning")
        await withPhase("clone", () =>
          ensureSharedClone({ remote, sharedPath: shared }),
        )

        // git made the shared clone with its own modes.
        await prepareRepositoryScope(ctx.orgId, ctx.repoId)
        await writeStep("checking_out")
        // A fetch with no depth gets the commits down to those that the
        // clone has. On a partial ingest with its base in the clone, the
        // target fetch thus gets the commits between them, and the diff
        // finds the merge base. With no base, it would get the full history
        // of a target below the tip of the clone (3.34 GB for a large
        // repository, CTX-1985), so the fetch gets only the target. Git
        // takes the shallow base for a commit with no parents: a merge above
        // it of a branch that forked below it still gets that branch's
        // history, as before this change.
        const fromHash = params.fromHash?.trim()
        const resolvedTarget = await withPhase("resolve_commit", async () =>
          resolveTargetCommitHash({
            remote,
            clonePath: shared,
            targetHash: params.targetHash,
            history: fromHash ? await hasCommit(shared, fromHash) : false,
          }),
        )

        let ingestMode: "full" | "partial" = "full"
        let changedPaths: string[] = []
        let deletedPaths: string[] = []
        let renames: { from: string; to: string }[] = []

        if (fromHash) {
          const diffResult = await withPhase("diff", async () => {
            // A base that the clone does not have connects to nothing, so
            // its fetch gets only the base; the merge base search deepens.
            const fromResolved = await ensureCommitInRepo(
              shared,
              fromHash,
              remote,
              false,
            )
            await ensureMergeBaseAvailable(
              shared,
              fromResolved,
              resolvedTarget,
              remote,
            )
            if (!(await isAncestor(shared, fromResolved, resolvedTarget)))
              return null
            return parseNameStatus(
              await diffRangeNameStatus({
                clonePath: shared,
                fromSha: fromResolved,
                toSha: resolvedTarget,
              }),
            )
          })
          if (diffResult) {
            ingestMode = "partial"
            changedPaths = diffResult.changedPaths
            deletedPaths = diffResult.deletedPaths
            renames = diffResult.renames
          }
        }

        signal?.throwIfAborted()
        await withPhase("checkout", () =>
          ensureCheckoutWorktree({
            sharedPath: shared,
            checkoutPath: ctx.clonePath,
            sha: resolvedTarget,
          }),
        )

        return {
          targetHash: resolvedTarget,
          ingestMode,
          changedPaths,
          deletedPaths,
          renames,
        }
      },
      ctx.clonePath,
    )
  })
}

/**
 * The Zoekt phase. On the sandbox path (ADR-081, decision 9), it is the one
 * index run of the checkout: Zoekt and each SCIP indexer, in a sandbox task.
 * It installs the checked Zoekt shards, and it stages the SCIP shards and
 * their outcomes for the SCIP phases. No index job starts in this container
 * then. `runSandbox` is the broker; a test gives it the real broker with the
 * settings of its local servers.
 */
export async function phaseZoekt(
  ctx: IndexPhaseRepoContext,
  runSandbox: typeof runIndexSandbox = runIndexSandbox,
): Promise<void> {
  const writeStep = monotonicWriteStep(ctx)
  await writeStep("indexing_search")
  const target = indexSandboxTarget()
  if (target) {
    await withPhase("zoekt", () => indexInSandbox(ctx, target, runSandbox))
    return
  }
  await withPhase("zoekt", () =>
    indexRepository({
      clonePath: ctx.clonePath,
      sharedClonePath: ctx.sharedClonePath,
      zoektRepoId: ctx.zoektRepoId,
      zoektName: ctx.zoektName,
      repoUrl: ctx.repoUrl,
      address: {
        orgId: ctx.orgId,
        repoId: ctx.repoId,
        checkoutKey: ctx.checkoutKey,
        kind: "zoekt",
      },
    }),
  )
}

/**
 * The outcome of each SCIP indexer of the last index run of a checkout in a
 * sandbox, in `outcome.json` of its run folder (`indexRunDir`). The broker
 * writes it from the strict run report, with the issue text and the error
 * text that it gives from the codes of the report.
 */
const indexRunOutcomeSchema = z.strictObject({
  commit: z.string(),
  indexers: z.record(
    z.string(),
    z.strictObject({
      outcome: z.enum(["indexed", "skipped", "failed"]),
      issue: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
})

type IndexRunOutcome = z.infer<typeof indexRunOutcomeSchema>

/**
 * The index run of the checkout in a sandbox (ADR-081). The SCIP shards and
 * their outcomes come first, so that a Zoekt failure does not stop the SCIP
 * phases, as on the in-container path. They go to the run folder of the
 * checkout, not to the shards of the checkout: on a partial ingest, a
 * language that detect does not select keeps its shard, as on the
 * in-container path. A run past its deadline gives no output: each language
 * that the checkout has skips with `timeout`, and the Zoekt phase fails.
 */
async function indexInSandbox(
  ctx: IndexPhaseRepoContext,
  target: IndexSandboxTarget,
  runSandbox: typeof runIndexSandbox,
): Promise<void> {
  const commit = await readGitHead(ctx.sharedClonePath, ctx.clonePath)
  if (!commit)
    throw new Error("Cannot index a repository without an immutable Git HEAD")
  const repo = { zoektRepoId: ctx.zoektRepoId, zoektName: ctx.zoektName }
  const runDir = indexRunDir(ctx.orgId, ctx.repoId, ctx.checkoutKey)
  // An older run never serves the SCIP phases of this run.
  await rm(runDir, { recursive: true, force: true })
  await mkdir(runDir)
  // The output goes to the cold volume, so that the Zoekt install is a rename.
  const stagingRoot = zoektStagingDirFromIndexDir(ZOEKT_INDEX_DIR)
  await mkdir(stagingRoot, { recursive: true })
  const outputDir = join(stagingRoot, randomUUID())
  try {
    const result = await runSandbox({
      target,
      sharedClonePath: ctx.sharedClonePath,
      commit,
      zoekt: repo,
      outputDir,
      runMs: INDEX_RUN_MS,
    })
    const indexers: IndexRunOutcome["indexers"] = {}
    if (result.status === "timeout") {
      for (const indexerId of await detectLanguages(ctx.clonePath)) {
        indexers[indexerId] = {
          outcome: "skipped",
          issue: scipIssueText(indexerId, { kind: "missing", gap: "timeout" }),
        }
        tryEmitIndexEvent("codesearch.index.scip.skipped", {
          indexerId,
          reason: "timeout",
        })
      }
    } else {
      for (const entry of result.report.indexers) {
        if (entry.indexer === "zoekt") continue
        const indexed = result.files.scip[entry.indexer]
        if (entry.outcome === "indexed" && indexed)
          await moveFile(indexed, join(runDir, `${entry.indexer}.scip`))
        // An indexed step with no shard in the tarball gave no index.
        const failure =
          entry.outcome === "indexed" && !indexed
            ? ({ class: "no_index" } as const)
            : entry.failure
        indexers[entry.indexer] = {
          outcome: failure ? "failed" : entry.outcome,
          ...(entry.issue
            ? { issue: scipIssueText(entry.indexer, entry.issue) }
            : {}),
          ...(failure
            ? { error: scipFailureText(entry.indexer, failure) }
            : {}),
        }
      }
    }
    const temporary = join(runDir, `outcome.json.${randomUUID()}.tmp`)
    await writeFile(
      temporary,
      JSON.stringify({ commit, indexers } satisfies IndexRunOutcome),
    )
    await rename(temporary, join(runDir, "outcome.json"))

    if (result.status === "timeout")
      throw new IndexRunFailedError(
        "The index run did not end before its deadline",
      )
    const zoekt = result.report.indexers.find(
      (entry) => entry.indexer === "zoekt",
    )
    if (zoekt?.outcome !== "indexed")
      throw new IndexRunFailedError(
        `zoekt-index gave the outcome ${zoekt?.outcome ?? "none"} in the index run`,
      )
    const address = {
      orgId: ctx.orgId,
      repoId: ctx.repoId,
      checkoutKey: ctx.checkoutKey,
      kind: "zoekt" as const,
    }
    // The strict reader checked each shard and gave it its real name.
    await zoektPublishLock.run(ctx.zoektName, async () => {
      const shardPaths = await installStagedShards(
        repo,
        join(outputDir, "zoekt"),
      )
      await uploadShards(repo, address, shardPaths)
    })
    void evictColdShards()
  } finally {
    await rm(outputDir, { recursive: true, force: true })
  }
}

/** A rename, or a copy and a rename when the two paths are on two volumes. */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    const temporary = `${to}.${randomUUID()}.tmp`
    await copyFile(from, temporary)
    await rename(temporary, to)
    await rm(from, { force: true })
  }
}

/**
 * Installs the shard of one SCIP indexer from the index run of the
 * checkout's commit (`indexInSandbox`): no job runs. An indexed shard is a
 * copy from the run folder, so that a second try of the phase installs it
 * again (a reader refuses a file with two links). A skip gets an empty shard. A failed indexer removes the shard and
 * fails the phase, and so does no outcome of this commit.
 */
async function installIndexRunOutcome(
  ctx: IndexPhaseRepoContext,
  language: string,
  shardPath: string,
): Promise<{ issue?: string }> {
  const runDir = indexRunDir(ctx.orgId, ctx.repoId, ctx.checkoutKey)
  const commit = await readGitHead(ctx.sharedClonePath, ctx.clonePath)
  const text = await readFile(join(runDir, "outcome.json"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    },
  )
  const run =
    text === undefined
      ? undefined
      : indexRunOutcomeSchema.parse(JSON.parse(text))
  const outcome = run?.commit === commit ? run.indexers[language] : undefined
  if (!outcome)
    throw new IndexRunFailedError(
      `The index run of this commit gave no outcome for ${language}`,
    )
  if (outcome.outcome === "failed") {
    await rm(shardPath, { force: true })
    throw new IndexRunFailedError(
      outcome.error ?? `SCIP indexer "${language}" failed in the index run`,
    )
  }
  if (outcome.outcome === "skipped") await writeEmptyShard(shardPath)
  else {
    const temporary = `${shardPath}.${randomUUID()}.tmp`
    await copyFile(join(runDir, `${language}.scip`), temporary)
    await rename(temporary, shardPath)
  }
  return outcome.issue ? { issue: outcome.issue } : {}
}

export async function phaseDetectLanguages(
  ctx: IndexPhaseRepoContext,
  params: {
    ingestMode: "full" | "partial"
    changedPaths: readonly string[]
    deletedPaths: readonly string[]
    renames: readonly { from: string; to: string }[]
  },
): Promise<DetectLanguagesResult> {
  const writeStep = monotonicWriteStep(ctx)
  await writeStep("detecting_languages")

  return withPhase("detect_languages", async () => {
    const detected = (await detectLanguages(ctx.clonePath)) as string[]
    let languagesToIndex: string[] =
      params.ingestMode === "full"
        ? detected
        : selectTouchedScipIndexers(detected as ScipIndexerId[], [
            ...params.changedPaths,
            ...params.deletedPaths,
            ...params.renames.flatMap(({ from, to }) => [from, to]),
          ])

    if (params.ingestMode === "partial") {
      const selected = new Set(languagesToIndex)
      for (const indexerId of detected) {
        const shardPath = scipLangShardPath(
          ctx.orgId,
          ctx.repoId,
          indexerId,
          ctx.checkoutKey,
        )
        if (await pathExists(shardPath)) continue
        selected.add(indexerId)
      }
      languagesToIndex = detected.filter((indexerId) => selected.has(indexerId))
    }

    // Advance total so UI knows how many scip:* slots exist.
    await writeStep("detecting_languages", detected)

    return {
      detectedLanguages: detected,
      languagesToIndex,
    }
  })
}

export async function phaseScipLanguage(
  ctx: IndexPhaseRepoContext,
  params: {
    language: string
    detectedLanguages: readonly string[]
  },
): Promise<{ issue?: string }> {
  const writeStep = monotonicWriteStep(ctx)
  const shardPath = scipLangShardPath(
    ctx.orgId,
    ctx.repoId,
    params.language,
    ctx.checkoutKey,
  )
  const result = await withPhase(`scip:${params.language}`, () =>
    onIndexSandboxPath()
      ? installIndexRunOutcome(ctx, params.language, shardPath)
      : runScipIndexer({
          indexerId: params.language as ScipIndexerId,
          orgId: ctx.orgId,
          repoId: ctx.repoId,
          checkoutPath: ctx.clonePath,
          shardPath,
        }),
  )
  await writeStep(`scip:${params.language}` as IndexingStepKey, [
    ...params.detectedLanguages,
  ])
  return result
}

export async function phaseMergeScip(
  ctx: IndexPhaseRepoContext,
  params: {
    detectedLanguages: readonly string[]
    languagesToMerge?: readonly string[]
  },
): Promise<{ shardCount: number }> {
  const writeStep = monotonicWriteStep(ctx)
  const detected = [...params.detectedLanguages]
  const languagesToMerge =
    params.languagesToMerge !== undefined
      ? [...params.languagesToMerge]
      : detected
  const checkout = {
    orgId: ctx.orgId,
    repoId: ctx.repoId,
    checkoutKey: ctx.checkoutKey,
  }
  try {
    await writeStep("merging_intelligence", detected)
    return await withPhase("scip_merge", () =>
      // The local write and the upload under one lock: a graph fetch of an
      // older index cannot replace the new file.
      withScipLock(ctx.scipIndexPath, async () => {
        const shardPaths = languagesToMerge.map((indexerId) =>
          scipLangShardPath(ctx.orgId, ctx.repoId, indexerId, ctx.checkoutKey),
        )
        if (
          params.languagesToMerge !== undefined &&
          languagesToMerge.length === 0
        ) {
          await discardScipShardFiles(
            detected.map((indexerId) =>
              scipLangShardPath(
                ctx.orgId,
                ctx.repoId,
                indexerId,
                ctx.checkoutKey,
              ),
            ),
          )
        }
        const result = await publishMergedScipIndex({
          detectedLanguages: detected,
          shardPaths,
          outputPath: ctx.scipIndexPath,
          checkoutPath: ctx.clonePath,
        })
        await uploadScipIndex(checkout, ctx.scipIndexPath)
        return result
      }),
    )
  } catch (error) {
    // No index then, locally or in S3: an empty manifest replaces the older
    // copy, so a graph read does not fetch it back.
    await withScipLock(ctx.scipIndexPath, async () => {
      await rm(ctx.scipIndexPath, { force: true })
      await uploadScipIndex(checkout, ctx.scipIndexPath)
    })
    throw error
  } finally {
    // The SCIP phases installed their shards from the index run in a
    // sandbox: its copies are of no more use.
    await rm(indexRunDir(ctx.orgId, ctx.repoId, ctx.checkoutKey), {
      recursive: true,
      force: true,
    })
  }
}

export async function phaseMarkCheckoutIndexed(
  ctx: IndexPhaseRepoContext,
): Promise<void> {
  const head = await readGitHead(ctx.sharedClonePath, ctx.clonePath)
  await withOrgDbContext(ctx.db, ctx.orgId, async (tx) => {
    const updated = await tx
      .update(repositoryCheckouts)
      .set({
        commitSha: head,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(repositoryCheckouts.repositoryId, ctx.repoId),
          eq(repositoryCheckouts.orgId, ctx.orgId),
          eq(repositoryCheckouts.checkoutKey, ctx.checkoutKey),
        ),
      )
      .returning({ id: repositoryCheckouts.id })
    if (updated.length === 0) {
      throw new Error(
        `repository_checkouts UPDATE 0 for ${ctx.repoId} ${ctx.checkoutKey}`,
      )
    }
  })
}
