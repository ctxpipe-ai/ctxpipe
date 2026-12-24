import { spawnSync } from "node:child_process"
import { basename, dirname, join, resolve } from "node:path"

const DEFAULT_MEMORY_ROOT = ".ai/memory"

/** Shared git toplevel resolution for init/status/doctor/capture. */
export function resolveRepoRoot(cwd = process.cwd()): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
  })
  if (result.status === 0 && result.stdout) return result.stdout.trim()
  return cwd
}

export function resolveMemoryRoot(cwd: string): string {
  return resolve(cwd, DEFAULT_MEMORY_ROOT)
}

/**
 * The folder of the capture inbox: `.ai/memory/events/` of the main checkout,
 * also from a linked worktree, so that an archived worktree does not lose
 * it. The main checkout is the parent of the git common dir when that dir is
 * the `.git` folder of a checkout; otherwise (a bare repository or a separate
 * git dir) the inbox stays in the current worktree (ADR-024).
 */
export function resolveEventsRoot(cwd = process.cwd()): string {
  const result = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, encoding: "utf8" },
  )
  const common = result.status === 0 ? result.stdout.trim() : ""
  const root =
    basename(common) === ".git" ? dirname(common) : resolveRepoRoot(cwd)
  return join(root, DEFAULT_MEMORY_ROOT, "events")
}
