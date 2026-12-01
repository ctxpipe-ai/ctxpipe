/**
 * The caches and temp files of the SCIP indexers, on the data volume
 * (`INDEXER_CACHE_DIR`), in one folder for each repository (ADR-079,
 * decision 6). No repository shares a cache or a temp folder with another.
 *
 * - `<orgId>/<repoId>/cache/` keeps the Go, npm, XDG and home caches of the
 *   repository across runs.
 * - `<orgId>/<repoId>/jobs/<uuid>/` is the job folder of one indexer run. Its
 *   `tmp/` folder is the temp folder of the run. The job folder is removed
 *   when the run ends.
 * - When a SCIP indexer slot starts above the size bound, the caches of the
 *   least recently used repositories are removed. Only one SCIP indexer runs
 *   at a time, so no run uses a cache then.
 */
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/**
 * Remove a tree. A Go module cache keeps its files and directories
 * read-only, so a process that is not root must make them writable first.
 */
async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "EACCES" && code !== "EPERM") throw error
    await execFileAsync("chmod", ["-R", "u+w", path])
    await rm(path, { recursive: true, force: true })
  }
}

/**
 * The cache and temp variables of an indexer child. The caches, and the home
 * folder (`~/.nuget`, `~/.dotnet`, `~/.gradle`, `~/.m2`), are in the cache of
 * the repository. Each temp setting is the temp folder of the job: no indexer
 * writes to a shared `/tmp`.
 */
export function indexerCacheEnv(
  cacheDir: string,
  tempDir: string,
): Record<string, string> {
  return {
    HOME: join(cacheDir, "home"),
    GOPATH: join(cacheDir, "go"),
    GOMODCACHE: join(cacheDir, "go", "pkg", "mod"),
    GOCACHE: join(cacheDir, "go-build"),
    npm_config_cache: join(cacheDir, "npm"),
    XDG_CACHE_HOME: join(cacheDir, "xdg", "cache"),
    XDG_CONFIG_HOME: join(cacheDir, "xdg", "config"),
    XDG_DATA_HOME: join(cacheDir, "xdg", "data"),
    CARGO_TARGET_DIR: join(cacheDir, "cargo-target"),
    TMPDIR: tempDir,
    GOTMPDIR: tempDir,
    JAVA_TOOL_OPTIONS: `-Djava.io.tmpdir=${tempDir}`,
  }
}

/**
 * Run `fn` with a new job folder of the repository whose indexer folder is
 * `scopeDir`, and give it the empty temp folder of the job and the cache of
 * the repository. Mark the cache as used now. Remove the job folder when `fn`
 * ends.
 */
export async function withIndexerJobDir<T>(
  scopeDir: string,
  fn: (tempDir: string, cacheDir: string) => Promise<T>,
): Promise<T> {
  const cacheDir = join(scopeDir, "cache")
  await mkdir(cacheDir, { recursive: true })
  const now = new Date()
  await utimes(cacheDir, now, now)
  const jobDir = join(scopeDir, "jobs", randomUUID())
  const tempDir = join(jobDir, "tmp")
  await mkdir(tempDir, { recursive: true })
  try {
    return await fn(tempDir, cacheDir)
  } finally {
    await removeTree(jobDir)
  }
}

/** The folders `<orgId>/<repoId>` of the repositories in the cache root. */
async function scopeDirs(cacheRoot: string): Promise<string[]> {
  const scopes: string[] = []
  for (const org of await readdir(cacheRoot, { withFileTypes: true })) {
    // `.scope-gids` holds the markers of the scope gids (scopeLayout.ts).
    if (!org.isDirectory() || org.name.startsWith(".")) continue
    for (const repo of await readdir(join(cacheRoot, org.name), {
      withFileTypes: true,
    })) {
      if (repo.isDirectory()) scopes.push(join(cacheRoot, org.name, repo.name))
    }
  }
  return scopes
}

/**
 * At startup: remove the job folders that a crash left behind, and the
 * folders of the layout before the cache of each repository (one cache that
 * all repositories shared).
 */
export async function removeIndexerJobDirs(cacheRoot: string): Promise<void> {
  await mkdir(cacheRoot, { recursive: true })
  // The folders of the shared layout. No org id has one of these names (an
  // org id starts with `org_`). Remove this list after the clean start of
  // ADR-079 (CTX-1898), which empties the data volume.
  for (const shared of ["go", "go-build", "npm", "xdg", "runs"]) {
    await removeTree(join(cacheRoot, shared))
  }
  for (const scopeDir of await scopeDirs(cacheRoot)) {
    await removeTree(join(scopeDir, "jobs"))
  }
}

/**
 * When the caches of all repositories hold more than `maxBytes`, remove the
 * caches of the least recently used repositories until they hold no more.
 * Call this only when no indexer runs.
 */
export async function boundIndexerCache(
  cacheRoot: string,
  maxBytes: number,
): Promise<{ bytes: number; removed: number }> {
  await mkdir(cacheRoot, { recursive: true })
  const caches: { path: string; bytes: number; usedMs: number }[] = []
  for (const scopeDir of await scopeDirs(cacheRoot)) {
    const path = join(scopeDir, "cache")
    const usedMs = await stat(path).then(
      (stats) => stats.mtimeMs,
      () => undefined,
    )
    if (usedMs === undefined) continue
    // `du` is much faster than a walk in JavaScript over a large module cache.
    const { stdout } = await execFileAsync("du", ["-sk", path])
    caches.push({ path, bytes: Number.parseInt(stdout, 10) * 1024, usedMs })
  }
  const bytes = caches.reduce((sum, cache) => sum + cache.bytes, 0)
  let left = bytes
  let removed = 0
  for (const cache of caches.sort((a, b) => a.usedMs - b.usedMs)) {
    if (left <= maxBytes) break
    await removeTree(cache.path)
    left -= cache.bytes
    removed++
  }
  return { bytes, removed }
}
