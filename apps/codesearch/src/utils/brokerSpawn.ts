import {
  type ChildProcess,
  type ChildProcessByStdio,
  execFile,
  spawn,
  type SpawnOptions,
} from "node:child_process"
import { basename, sep } from "node:path"
import type { Readable, Writable } from "node:stream"
import { promisify } from "node:util"

import {
  DATA_VOLUME_DIR,
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  ZOEKT_HOT_DIR,
  ZOEKT_INDEX_DIR,
} from "../config/paths.js"

/** The data folders of codesearch. The folder names below them name a scope. */
export function brokerDataRoots(): string[] {
  return [REPO_CACHE_DIR, INDEXER_CACHE_DIR, ZOEKT_INDEX_DIR, ZOEKT_HOT_DIR]
}

/**
 * The error text without an absolute path in the data of codesearch: such a path holds the scope folder name of a
 * repository.
 */
export function withoutDataPaths(text: string): string {
  let result = text
  for (const root of new Set([DATA_VOLUME_DIR, ...brokerDataRoots()])) {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    result = result.replace(
      new RegExp(`${escaped}(?![\\w-])[^\\s'"\`]*`, "g"),
      "<data>",
    )
  }
  return result
}

/**
 * Each process in the container can read the argv of each other process,
 * also a job in the sandbox (ADR-079, decision 7). So the argv of a child of
 * codesearch holds no path below a data folder: the folder names there name
 * a scope. The child starts in the folder, with relative paths
 * (`childArgv`, which also refuses an org or repository id). Throws for the
 * first element that breaks the rule, and for an indexer, `zoekt-index` or
 * `ast-grep` as the command.
 */
export function assertBrokerArgv(argv: readonly string[]): void {
  // Each indexer, zoekt-index and ast-grep reads repository files, so it
  // runs only as a job of the checkout sandbox, after `checkout-sandbox run
  // --` (ADR-079, decision 4).
  if (
    /^(scip[-_].+|pyrefly|rust-analyzer|debian-lsp|zoekt-index|ast-grep|sg)$/.test(
      basename(argv[0] ?? ""),
    )
  )
    throw new Error(
      `${argv[0]} runs only in the checkout sandbox (ADR-079, decision 4)`,
    )
  assertNoDataPath(argv)
}

/**
 * Throws for the first element of `argv` that holds a path below a data
 * folder (ADR-079, decision 7).
 */
function assertNoDataPath(argv: readonly string[]): void {
  argv.forEach((part, index) => {
    if (brokerDataRoots().some((root) => part.includes(`${root}${sep}`)))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds a data path (ADR-079, decision 7)`,
      )
  })
}

/**
 * `Bun.spawn` after {@link assertBrokerArgv}. Each child of codesearch starts
 * here, in {@link runBrokerCommand} or in {@link spawnBrokerStreams}.
 */
export function spawnBroker<
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(
  argv: string[],
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
): Bun.Subprocess<In, Out, Err> {
  assertBrokerArgv(argv)
  return Bun.spawn(argv, options)
}

/**
 * A child with Node streams for its stdin, stdout and stderr, after
 * {@link assertBrokerArgv}.
 */
export function spawnBrokerStreams(
  argv: [string, ...string[]],
  cwd: string,
): ChildProcessByStdio<Writable, Readable, Readable> {
  assertBrokerArgv(argv)
  const [command, ...args] = argv
  return spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] })
}

/**
 * A Node child with its own stdio, after {@link assertBrokerArgv}: the
 * checkout-sandbox wrapper with its grant and status pipes, its `reap` and
 * `self-test` commands, and the short `flock` that takes the volume lock.
 */
export function spawnBrokerChild(
  argv: [string, ...string[]],
  options: SpawnOptions,
): ChildProcess {
  assertBrokerArgv(argv)
  const [command, ...args] = argv
  return spawn(command, args, options)
}

/**
 * A job of an index run in its isolated sandbox (ADR-081, decision 2): an
 * indexer or `zoekt-index`, as a child of the runner. The VM of the task is
 * the boundary, and the runner has no capability, so the job starts with no
 * wrapper. The argv holds no data path, as for each other child. Only the
 * start path of the runner calls it (`useIsolatedTaskJobs`, which refuses
 * root).
 */
export function spawnIsolatedTaskJob(
  argv: [string, ...string[]],
  options: SpawnOptions,
): ChildProcess {
  assertNoDataPath(argv)
  const [command, ...args] = argv
  return spawn(command, args, options)
}

/**
 * Runs a short command in `cwd` after {@link assertBrokerArgv}, and returns
 * its stdout. A failed command throws.
 */
export async function runBrokerCommand(
  argv: [string, ...string[]],
  cwd: string,
): Promise<string> {
  assertBrokerArgv(argv)
  const [command, ...args] = argv
  const { stdout } = await promisify(execFile)(command, args, { cwd })
  return stdout
}
