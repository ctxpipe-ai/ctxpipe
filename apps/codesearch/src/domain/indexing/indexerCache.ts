/**
 * The caches and temp files of the SCIP indexers, in one folder for each
 * repository (ADR-079, decision 6): the caches in the indexer cache
 * (`INDEXER_CACHE_DIR`), and the job folders beside the checkouts in the
 * repository cache. No repository shares a cache or a temp folder with another.
 *
 * - `<scope name>/cache/` keeps the Go, npm, XDG and home caches of the
 *   repository across runs, until the layout reset empties the full data
 *   volume.
 * - The job folder of one indexer run is `jobs/<uuid>/` beside the checkouts
 *   of the repository, in the repository cache (`repositoryJobsDir`). Its
 *   `tmp/` folder is the temp folder of the run. The job folder is removed
 *   when the run ends.
 * - When a SCIP indexer slot starts above the size bound, the caches of the
 *   least recently used repositories are removed. Only one SCIP indexer runs
 *   at a time, so no run uses a cache then.
 */
import { randomUUID } from "node:crypto"
import { mkdir, rm, stat, utimes } from "node:fs/promises"
import { join } from "node:path"

import { indexerCacheDirOf, scopeDirs } from "../../config/paths.js"
import { runBrokerCommand } from "../../utils/brokerSpawn.js"
import { DEFAULT_ROOTS, repositoryScopes } from "../repositories/scopeLayout.js"
import { giveBackToRoot, removeJobTrees } from "../sandbox/ownership.js"

/**
 * Remove a tree. A job can make a tree deeper than `PATH_MAX`, which a
 * removal by full path cannot remove or removes only in quadratic time. Thus
 * a root broker lets the wrapper remove each tree by name from folder to
 * folder. The wrapper also takes each folder, because root has no
 * `DAC_OVERRIDE`.
 *
 * Off the codesearch image, codesearch is not root and runs no job. A Go
 * module cache keeps its files and directories read-only, so it must make
 * them writable first. The tree is the cwd of `chmod`, because its path
 * holds the org and repository ids, and each process can read the argv
 * (ADR-079, decision 7).
 */
export async function removeTree(path: string): Promise<void> {
  if (process.getuid?.() === 0) return removeJobTrees([path])
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "EACCES" && code !== "EPERM") throw error
    await runBrokerCommand(["chmod", "-R", "u+w", "."], path)
    await rm(path, { recursive: true, force: true })
  }
}

/**
 * The cache and temp variables of an indexer child. The caches, the Cargo
 * home and the home folder (`~/.gradle`, `~/.m2`) are in the cache of the
 * repository. Each temp setting is the temp folder of the job: no indexer
 * writes to a shared `/tmp`. Each indexer runs in the checkout sandbox,
 * which has no network (ADR-079, decision 5): Go, Cargo and Maven make no
 * registry attempt. An index run in its isolated sandbox runs its jobs with
 * no wrapper (ADR-081), so the downloads of the build tools also go to a
 * proxy that answers nothing: the proxy variables for curl, wget, pip, npm
 * and Cargo, and the proxy properties of each JVM (Maven, Gradle and their
 * wrappers), with no host that skips the proxy.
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
    // The toolchain stays in the image: RUSTUP_HOME, RUSTC and PATH name it.
    CARGO_HOME: join(cacheDir, "cargo"),
    CARGO_TARGET_DIR: join(cacheDir, "cargo-target"),
    GOPROXY: "off",
    // No checksum database lookup. No GOFLAGS=-mod=readonly: it is the
    // default of Go with no vendor folder, and with a vendor folder it would
    // turn off the vendor mode that a vendored module needs offline.
    GOSUMDB: "off",
    CARGO_NET_OFFLINE: "true",
    MAVEN_ARGS: "--offline",
    TMPDIR: tempDir,
    GOTMPDIR: tempDir,
    // The JVM reads its home from /etc/passwd, not from HOME: Maven and Gradle
    // keep their caches below `user.home`.
    JAVA_TOOL_OPTIONS: [
      `-Djava.io.tmpdir=${tempDir}`,
      `-Duser.home=${join(cacheDir, "home")}`,
      ...["http", "https"].flatMap((scheme) => [
        `-D${scheme}.proxyHost=127.0.0.1`,
        `-D${scheme}.proxyPort=9`,
      ]),
      "-Dhttp.nonProxyHosts=",
    ].join(" "),
    ...Object.fromEntries(
      ["http_proxy", "https_proxy", "all_proxy"].flatMap((name) => [
        [name, "http://127.0.0.1:9"],
        [name.toUpperCase(), "http://127.0.0.1:9"],
      ]),
    ),
  }
}

/**
 * Run `fn` with a new job folder in `jobsDir`, the job folders of the
 * repository, and give it the empty temp folder of the job. Mark `cacheDir`,
 * the cache of the repository, as used now. Remove the job folder when `fn`
 * ends.
 */
export async function withIndexerJobDir<T>(
  dirs: { jobsDir: string; cacheDir: string },
  fn: (tempDir: string) => Promise<T>,
): Promise<T> {
  await mkdir(dirs.cacheDir, { recursive: true })
  const now = new Date()
  await utimes(dirs.cacheDir, now, now)
  const jobDir = join(dirs.jobsDir, randomUUID())
  const tempDir = join(jobDir, "tmp")
  await mkdir(tempDir, { recursive: true })
  try {
    return await fn(tempDir)
  } finally {
    await removeTree(jobDir)
  }
}

/** At startup: remove the job folders that a crash left behind. */
export async function removeIndexerJobDirs(
  repoCacheDir: string = DEFAULT_ROOTS.repoCacheDir,
): Promise<void> {
  const roots = {
    repoCacheDir,
    indexerCacheDir: indexerCacheDirOf(repoCacheDir),
  }
  for (const name of await repositoryScopes(repoCacheDir))
    await removeTree(scopeDirs(name, roots).jobs)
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
  for (const name of await repositoryScopes(cacheRoot)) {
    // Only the indexer root matters here: the cache of the scope.
    const path = scopeDirs(name, {
      repoCacheDir: cacheRoot,
      indexerCacheDir: cacheRoot,
    }).cache
    const usedMs = await stat(path).then(
      (stats) => stats.mtimeMs,
      () => undefined,
    )
    if (usedMs === undefined) continue
    // `du` is much faster than a walk in JavaScript over a large module cache.
    // The cache is its cwd: no id in argv (ADR-079, decision 7). Root has no
    // DAC override, so it cannot read a folder that a job left closed: the
    // wrapper gives the tree back to root first, and takes each folder.
    const stdout = await runBrokerCommand(["du", "-sk", "."], path).catch(
      async (error: unknown) => {
        if (process.getuid?.() !== 0) throw error
        await giveBackToRoot([path])
        return runBrokerCommand(["du", "-sk", "."], path)
      },
    )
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
