import { createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

/**
 * Zoekt index and git clone cache directories.
 *
 * Defaults match production Docker (`/data/...`). Host dev sets `ZOEKT_INDEX_DIR`
 * and `REPO_CACHE_DIR` (see `scripts/dev-apps.sh`) to writable paths under
 * `apps/codesearch/.data/`.
 *
 * Durable Zoekt shards live in `ZOEKT_INDEX_DIR` (cold). `zoekt-webserver`
 * watches `ZOEKT_HOT_DIR` (sibling `zoekt-hot`), which holds only symlinks to
 * pinned cold shards. Hot is derived from the cold path — no separate env var.
 */
export const ZOEKT_INDEX_DIR =
  process.env["ZOEKT_INDEX_DIR"] ?? "/data/zoekt-index"
export const REPO_CACHE_DIR =
  process.env["REPO_CACHE_DIR"] ?? "/data/repo-cache"

/** The data volume: the parent of the repository cache. */
export const DATA_VOLUME_DIR = dirname(REPO_CACHE_DIR)

/**
 * The volume lock of the checkout sandbox (ADR-079, decision 2): one task on
 * the data volume has job uids in use or runs the recovery at a time.
 */
export const VOLUME_LOCK_PATH = volumeLockPath(REPO_CACHE_DIR)

/**
 * True when the repository cache is in the codesearch data volume `/data`
 * (production, Compose, the CDK task). Then the parent of the repository
 * cache holds only codesearch data. An operator path (`REPO_CACHE_DIR`) can
 * have a parent with other data.
 */
export const ON_DATA_VOLUME = process.env["REPO_CACHE_DIR"] === undefined

/**
 * True when the operator sets a data path (`REPO_CACHE_DIR` or
 * `ZOEKT_INDEX_DIR`). An older release could write to that path, so the
 * start needs `CODESEARCH_DATA_TOKEN` (`resetDataForLayout`).
 */
export const OPERATOR_DATA_PATHS =
  !ON_DATA_VOLUME || process.env["ZOEKT_INDEX_DIR"] !== undefined

/**
 * A value of the deploy that no older writer of the data knew: the CDK gives
 * the ID of the access point of the data location, hosted the name of its
 * data folder (`resetDataForLayout`).
 */
export const DATA_TOKEN = process.env["CODESEARCH_DATA_TOKEN"]

/**
 * The caches of the SCIP indexers, one folder for each repository: sibling
 * `indexer-cache` of the repository cache, so it is on the data volume.
 */
export const INDEXER_CACHE_DIR = indexerCacheDirOf(REPO_CACHE_DIR)

/** The indexer cache beside the repository cache `repoCacheDir`. */
export function indexerCacheDirOf(repoCacheDir: string): string {
  return join(dirname(repoCacheDir), "indexer-cache")
}

/**
 * The volume lock of the data volume (ADR-079, decision 2): a `flock` file
 * beside the repository cache. The layout reset keeps it.
 */
export function volumeLockPath(repoCacheDir: string): string {
  return join(dirname(repoCacheDir), ".codesearch-lock")
}

/**
 * The file that tells `start.sh` that the start steps under the volume lock
 * have ended, so that it starts zoekt-webserver. Only root can write its
 * folder, which `start.sh` makes. Off the image, the folder is missing.
 */
export const START_DONE_PATH = "/run/codesearch/started"

/** The file of the key of the scope names, in the repository cache. */
export function scopeKeyPath(repoCacheDir: string): string {
  return join(repoCacheDir, ".scope-key")
}

/** A staged key (`.scope-key.<uuid>.tmp`), the start of a task. */
export const STAGED_SCOPE_KEY = /^\.scope-key\.[0-9a-f-]{36}\.tmp$/

/** The file that names the cache layout of the data, in the repository cache. */
export function layoutFilePath(repoCacheDir: string): string {
  return join(repoCacheDir, ".codesearch-layout")
}

/**
 * The lock files of the checkouts (`withCheckoutLock`), in the repository
 * cache, so that each task on the same volume uses the same files. No scope
 * name starts with `.`, so no scope folder has this name.
 */
export function checkoutLocksDir(repoCacheDir: string): string {
  return join(repoCacheDir, ".checkout-locks")
}

const scopeKeys = new Map<string, Buffer>()

/**
 * The key of the scope names: 32 random bytes in `.scope-key` of the
 * repository cache, which only the service reads (mode 0600). The first use
 * writes the key to a staged file and links it into place, so no task reads
 * a key that is not fully written: when two tasks make it at the same time,
 * the link of the first wins and both read it. The file stays with the
 * cache, so the names stay.
 */
function scopeKey(repoCacheDir: string): Buffer {
  const path = scopeKeyPath(repoCacheDir)
  const known = scopeKeys.get(path)
  if (known) return known
  mkdirSync(repoCacheDir, { recursive: true })
  const staged = `${path}.${randomUUID()}.tmp`
  writeFileSync(staged, randomBytes(32), { flag: "wx", mode: 0o600 })
  try {
    linkSync(staged, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    rmSync(staged, { force: true })
  }
  checkScopeKeyFile(path)
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error(`${path} holds no scope key`)
  scopeKeys.set(path, key)
  return key
}

/**
 * Refuses a key file that this process did not write: the key is a regular
 * file of the uid of codesearch, mode 0600, with one link. The staged link
 * of the task that wrote the key goes away at once, so a second link gets a
 * short wait.
 */
function checkScopeKeyFile(path: string): void {
  for (let attempt = 0; ; attempt++) {
    const info = lstatSync(path)
    const own =
      info.isFile() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o777) === 0o600
    if (!own) throw new Error(`${path} is not a key file of codesearch`)
    if (info.nlink === 1) return
    if (attempt >= 50) {
      // A staged key of the same file is the start of a task that ended
      // before it removed its staged link: remove it. Each other link fails.
      const folder = dirname(path)
      const staged = readdirSync(folder).filter(
        (name) =>
          STAGED_SCOPE_KEY.test(name) &&
          lstatSync(join(folder, name)).ino === info.ino,
      )
      if (staged.length !== info.nlink - 1)
        throw new Error(`${path} has more than one link: no scope key`)
      for (const name of staged) rmSync(join(folder, name), { force: true })
      continue
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}

/**
 * The folder name of the repository scope `<orgId>/<repoId>` in each cache
 * root: an HMAC of the ids with the scope key. A sandboxed job cannot read
 * the key, so it cannot compute the name of another scope.
 */
export function scopeName(
  orgId: string,
  repoId: string,
  repoCacheDir = REPO_CACHE_DIR,
): string {
  return createHmac("sha256", scopeKey(repoCacheDir))
    .update(JSON.stringify([orgId, repoId]))
    .digest("hex")
}

/**
 * The folder of a repository in the repository cache: its shared clone,
 * checkouts and job folders.
 */
export function repositoryScopeDir(
  orgId: string,
  repoId: string,
  repoCacheDir = REPO_CACHE_DIR,
): string {
  return join(repoCacheDir, scopeName(orgId, repoId, repoCacheDir))
}

/**
 * The folders of the scope `name` (`scopeName`) in the cache roots: the
 * scope folder in each root, and the checkouts, the job folders and the
 * cache in it. The helpers above name a repository by its ids; these name
 * the folders of a scope that the start finds on disk.
 */
export function scopeDirs(
  name: string,
  roots: { repoCacheDir: string; indexerCacheDir: string },
) {
  const repoScope = join(roots.repoCacheDir, name)
  const cacheScope = join(roots.indexerCacheDir, name)
  return {
    repoScope,
    sharedClone: join(repoScope, "shared.git"),
    checkouts: join(repoScope, "checkouts"),
    jobs: join(repoScope, "jobs"),
    cacheScope,
    cache: join(cacheScope, "cache"),
  }
}

/**
 * The job folders of the indexer runs of a repository, beside its checkouts
 * (ADR-079, decisions 6 and 7). A path from a checkout to a job folder
 * (`../../jobs/<job id>/…`) then holds no org or repository id.
 */
export function repositoryJobsDir(
  orgId: string,
  repoId: string,
  repoCacheDir = REPO_CACHE_DIR,
): string {
  return scopeDirs(scopeName(orgId, repoId, repoCacheDir), {
    repoCacheDir,
    indexerCacheDir: indexerCacheDirOf(repoCacheDir),
  }).jobs
}

/**
 * The indexer folder of a repository: its cache (`cache/`). The job folders
 * of its runs are beside its checkouts (`repositoryJobsDir`). Its name is the
 * scope name of the repository.
 */
export function indexerScopeDir(orgId: string, repoId: string): string {
  return scopeDirs(scopeName(orgId, repoId), {
    repoCacheDir: REPO_CACHE_DIR,
    indexerCacheDir: INDEXER_CACHE_DIR,
  }).cacheScope
}

/** The indexer cache of a repository: the caches and the home of its runs. */
export function repositoryIndexerCacheDir(
  orgId: string,
  repoId: string,
): string {
  return scopeDirs(scopeName(orgId, repoId), {
    repoCacheDir: REPO_CACHE_DIR,
    indexerCacheDir: INDEXER_CACHE_DIR,
  }).cache
}

/** The lock files of the checkouts of this process. */
export const CHECKOUT_LOCKS_DIR = checkoutLocksDir(REPO_CACHE_DIR)

/** Hot symlink dir for zoekt-webserver: sibling `zoekt-hot` of the cold index. */
export function zoektHotDirFromIndexDir(indexDir: string): string {
  return join(dirname(indexDir), "zoekt-hot")
}

export const ZOEKT_HOT_DIR = zoektHotDirFromIndexDir(ZOEKT_INDEX_DIR)

/**
 * Staging directories of Zoekt builds and shard store fetches, in
 * `<cold>/.build`: on the cold volume, so the move into cold is a rename.
 */
export function zoektStagingDirFromIndexDir(indexDir: string): string {
  return join(indexDir, ".build")
}

/** Local manifest copies of the shard store, in `<cold>/.store`. */
export function zoektStoreDirFromIndexDir(indexDir: string): string {
  return join(indexDir, ".store")
}

/**
 * Zoekt webserver base URL. In Docker Compose this is the service name; in
 * production (Railway) where both processes share a single container it should
 * be overridden to http://localhost:6070 via the ZOEKT_WEBSERVER_URL env var.
 */
export const ZOEKT_WEBSERVER_URL =
  process.env["ZOEKT_WEBSERVER_URL"] ?? "http://zoekt-webserver:6070"
