import { readdir, realpath, rm, stat } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

import { spawnBroker } from "../../utils/brokerSpawn.js"
import { brokerGitEnv } from "../../utils/git.js"
import { withCheckoutLock } from "./checkoutLock.js"
import { readJobOutputFile } from "./paths.js"
import { resetSharedCloneConfig } from "./sharedCloneConfig.js"

const queues = new Map<string, Promise<unknown>>()

/**
 * Runs `fn` alone for one shared clone: a fetch, a `worktree add`, and a
 * `worktree remove` of one repository never run at the same time. One
 * codesearch process owns the cache, so a lock in memory is sufficient.
 * Git lock files that a killed process left in the shared clone are removed
 * first; no git command of this clone runs at that time. With `checkoutPath`,
 * the lock files of that worktree are removed too. The locks of other
 * worktrees stay, because an index operation of another key can run a git
 * command in its worktree outside this queue. Then the config of the clone
 * is written again with only the keys of the broker
 * ({@link resetSharedCloneConfig}).
 */
export async function withSharedClone<T>(
  sharedPath: string,
  fn: () => Promise<T>,
  checkoutPath?: string,
): Promise<T> {
  const previous = queues.get(sharedPath) ?? Promise.resolve()
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      await removeStaleGitLocks(sharedPath, checkoutPath)
      // Each git command of `fn` reads only the fixed config (ADR-079).
      if (await pathExists(join(sharedPath, "config")))
        await resetSharedCloneConfig(sharedPath)
      return fn()
    })
  const tail = run.catch(() => undefined)
  queues.set(sharedPath, tail)
  try {
    return await run
  } finally {
    if (queues.get(sharedPath) === tail) queues.delete(sharedPath)
  }
}

async function removeStaleGitLocks(
  sharedPath: string,
  checkoutPath: string | undefined,
): Promise<void> {
  const adminDir = checkoutPath
    ? await worktreeGitDir(sharedPath, checkoutPath)
    : null
  const locks = [
    join(sharedPath, "index.lock"),
    join(sharedPath, "shallow.lock"),
    join(sharedPath, "config.lock"),
    join(sharedPath, "packed-refs.lock"),
    ...(adminDir
      ? [join(adminDir, "index.lock"), join(adminDir, "HEAD.lock")]
      : []),
  ]
  for (const lock of locks) await rm(lock, { force: true })
}

/**
 * The folder in `<shared>/worktrees/` that holds the git state of the
 * worktree at `checkoutPath`: the one whose `gitdir` file names
 * `<checkoutPath>/.git`. Gives null when the path is not a worktree of the
 * shared clone. A job can write its checkout, so this never reads the `.git`
 * file of the checkout (ADR-079, decision 4); a job cannot write the shared
 * clone.
 */
export async function worktreeGitDir(
  sharedPath: string,
  checkoutPath: string,
): Promise<string | null> {
  const worktrees = join(sharedPath, "worktrees")
  const names = await readdir(worktrees).catch(() => [] as string[])
  const wanted = new Set([
    join(resolve(checkoutPath), ".git"),
    join(await realpathOrSelf(checkoutPath), ".git"),
  ])
  for (const name of names) {
    const gitdir = await readJobOutputFile(
      join(worktrees, name, "gitdir"),
      4096,
    ).catch(() => null)
    if (gitdir !== null && wanted.has(gitdir.toString("utf8").trim()))
      return join(worktrees, name)
  }
  return null
}

/**
 * A git command of the broker on an explicit repository: `gitDir` is the
 * shared clone or a worktree folder in it, and `workTree` the checkout. A
 * worktree command never asks for a credential or reads a remote.
 */
async function runGit(
  args: string[],
  where: { cwd: string; gitDir: string; workTree?: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const subprocess = spawnBroker(["git", ...args], {
    cwd: where.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: brokerGitEnv(where),
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  return { exitCode, stdout, stderr }
}

async function git(
  args: string[],
  where: { cwd: string; gitDir: string; workTree?: string },
): Promise<string> {
  const result = await runGit(args, where)
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args[0]} failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
    )
  return result.stdout
}

async function realpathOrSelf(path: string): Promise<string> {
  return realpath(path).catch(() => path)
}

/**
 * Makes `checkoutPath` a detached worktree of the shared clone at `sha`.
 * A worktree that exists is moved to `sha`; otherwise a new worktree is
 * added at the path. Call it inside `withSharedClone`. A checkout writes
 * files through the filters of the config, so the config of the clone is
 * written again here too ({@link resetSharedCloneConfig}), also when a
 * caller skips `withSharedClone`. It holds the lock of the checkout, so no
 * job that can write the checkout runs at that time.
 */
export function ensureCheckoutWorktree(input: {
  sharedPath: string
  checkoutPath: string
  sha: string
}): Promise<void> {
  return withCheckoutLock(input.checkoutPath, async () => {
    await resetSharedCloneConfig(input.sharedPath)
    const gitDir = await worktreeGitDir(input.sharedPath, input.checkoutPath)
    if (gitDir) {
      await git(["checkout", "--force", "--detach", input.sha], {
        cwd: input.checkoutPath,
        gitDir,
        workTree: input.checkoutPath,
      })
      return
    }
    const shared = { cwd: input.sharedPath, gitDir: input.sharedPath }
    await git(["worktree", "prune"], shared)
    // A path relative to the shared clone: no tenant id in argv (decision 7).
    await git(
      [
        "worktree",
        "add",
        "--force",
        "--detach",
        relative(input.sharedPath, input.checkoutPath),
        input.sha,
      ],
      shared,
    )
  })
}

/**
 * Deletes the worktree at `checkoutPath` and its registration in the shared
 * clone. A path that is not a worktree is deleted as a plain directory. Call
 * it inside `withSharedClone`. It holds the lock of the checkout, as
 * `ensureCheckoutWorktree` does.
 */
export function removeCheckoutWorktree(input: {
  sharedPath: string
  checkoutPath: string
}): Promise<void> {
  return withCheckoutLock(input.checkoutPath, async () => {
    const shared = { cwd: input.sharedPath, gitDir: input.sharedPath }
    if (await worktreeGitDir(input.sharedPath, input.checkoutPath)) {
      const removed = await runGit(
        [
          "worktree",
          "remove",
          "--force",
          "--force",
          relative(input.sharedPath, input.checkoutPath),
        ],
        shared,
      )
      if (removed.exitCode === 0) return
    }
    await rm(input.checkoutPath, { recursive: true, force: true })
    if (await pathExists(input.sharedPath))
      await git(["worktree", "prune"], shared)
  })
}

/** Drops the registrations of worktrees whose directory is gone. */
export async function pruneWorktrees(sharedPath: string): Promise<void> {
  if (await pathExists(sharedPath))
    await git(["worktree", "prune"], { cwd: sharedPath, gitDir: sharedPath })
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}
