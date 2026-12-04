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
export const VOLUME_LOCK_PATH = join(DATA_VOLUME_DIR, ".codesearch-lock")

/**
 * The caches of the SCIP indexers, one folder for each repository: sibling
 * `indexer-cache` of the repository cache, so it is on the data volume.
 */
export const INDEXER_CACHE_DIR = join(DATA_VOLUME_DIR, "indexer-cache")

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
  return join(repoCacheDir, orgId, repoId, "jobs")
}

/**
 * The indexer folder of a repository: its cache (`cache/`). The job folders
 * of its runs are beside its checkouts (`repositoryJobsDir`).
 */
export function indexerScopeDir(
  orgId: string,
  repoId: string,
  indexerCacheDir = INDEXER_CACHE_DIR,
): string {
  return join(indexerCacheDir, orgId, repoId)
}

/** The indexer cache of a repository: the caches and the home of its runs. */
export function repositoryIndexerCacheDir(
  orgId: string,
  repoId: string,
): string {
  return join(indexerScopeDir(orgId, repoId), "cache")
}

/**
 * The cache layout version file, in the repository cache: Docker Compose
 * mounts that directory as its own volume, so the file stays with the cache.
 * No org id starts with `.`, so no repository path uses this name.
 */
export const CACHE_LAYOUT_MARKER = join(REPO_CACHE_DIR, ".codesearch-layout")

/**
 * The lock files of the checkouts (`withCheckoutLock`), in the repository
 * cache, so that each task on the same volume uses the same files. No org id
 * starts with `.`, so no repository path uses this name.
 */
export const CHECKOUT_LOCKS_DIR = join(REPO_CACHE_DIR, ".checkout-locks")

/** Hot symlink dir for zoekt-webserver: sibling `zoekt-hot` of the cold index. */
export function zoektHotDirFromIndexDir(indexDir: string): string {
  return join(dirname(indexDir), "zoekt-hot")
}

export const ZOEKT_HOT_DIR = zoektHotDirFromIndexDir(ZOEKT_INDEX_DIR)

/**
 * The file that tells `start.sh` that the start steps under the volume lock
 * have ended, so that it starts zoekt-webserver. Only root can write its
 * folder, which `start.sh` makes. Off the image, the folder is missing.
 */
export const START_DONE_PATH = "/run/codesearch/started"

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
