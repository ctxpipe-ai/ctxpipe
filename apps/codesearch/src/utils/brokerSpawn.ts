import { type ChildProcessByStdio, execFile, spawn } from "node:child_process"
import { sep } from "node:path"
import type { Readable, Writable } from "node:stream"
import { promisify } from "node:util"

import {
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
 * Each process in the container can read the argv of each other process,
 * also a job in the sandbox (ADR-079, decision 7). So the argv of a child of
 * codesearch holds no path below a data folder (the folder names there name
 * a scope) and no org or repository id of `scope`. The child starts in the
 * folder, with relative paths (`childArgv`). Throws for the first element
 * that breaks the rule.
 */
export function assertBrokerArgv(
  argv: readonly string[],
  scope?: { orgId: string; repoId: string },
): void {
  argv.forEach((part, index) => {
    if (brokerDataRoots().some((root) => part.includes(`${root}${sep}`)))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds a data path (ADR-079, decision 7)`,
      )
    if (scope && (part.includes(scope.orgId) || part.includes(scope.repoId)))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds a tenant id (ADR-079, decision 7)`,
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
  scope?: { orgId: string; repoId: string },
): Bun.Subprocess<In, Out, Err> {
  assertBrokerArgv(argv, scope)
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
