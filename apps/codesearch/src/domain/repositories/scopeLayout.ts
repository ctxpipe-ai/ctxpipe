/**
 * The folder layout of the repository scopes (ADR-079, CTX-1893). A sandboxed
 * job runs as a job uid whose one supplementary group is the scope gid of its
 * repository. Landlock does not control `stat` and `readlink`, so the folder
 * modes make the folders of the other scopes closed to the job:
 *
 * - The cache roots and the organization folders are `root:root 0711`: a job
 *   can pass through them, but it cannot list them.
 * - The scope folders `<orgId>/<repoId>` in the repository cache and in the
 *   indexer cache are `root:<scope gid> 0710`. Only a job of that scope can
 *   pass through them. A job of another scope gets EACCES on each path below
 *   them, so it cannot `stat` or `readlink` a known path there.
 * - `checkouts` and `jobs` in a scope are `root:<scope gid> 0710`, and the
 *   shared clone is `root:root 0700`.
 * - The Zoekt folders are closed to each job (`0700`).
 *
 * Each scope gets a gid that no other scope ever gets, also after its folders
 * are removed: the marker of the gid stays, so no new scope gets the group of
 * files that an old scope left. The markers are in the indexer cache, which
 * the layout reset keeps, and each preparation gives back the marker of the
 * gid that its folders hold.
 *
 * The broker prepares a scope when the clone phase makes it, before each
 * indexer job, and for each scope on disk at startup.
 */
import { randomInt, randomUUID } from "node:crypto"
import {
  chmod,
  lchown,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import {
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  ZOEKT_HOT_DIR,
  ZOEKT_INDEX_DIR,
} from "../../config/paths.js"

/**
 * The scope gids: above the job uids (100000 to 999999) and the reaper uids
 * (1100000 to 1999999) of the checkout sandbox, so that no scope gid is the
 * gid of a job or of a reaper.
 */
export const SCOPE_GID_MIN = 2_000_000
export const SCOPE_GID_MAX = 2_147_483_647

export type ScopeRoots = { repoCacheDir: string; indexerCacheDir: string }

const DEFAULT_ROOTS: ScopeRoots = {
  repoCacheDir: REPO_CACHE_DIR,
  indexerCacheDir: INDEXER_CACHE_DIR,
}

/**
 * The gid registry in the indexer cache: a marker `<gid>` for each gid that
 * was given, and a claim `scopes/<orgId>/<repoId>` that holds the gid of each
 * scope. No org id starts with `.`, so no scope uses this name.
 */
export function scopeGidDir(roots: ScopeRoots): string {
  return join(roots.indexerCacheDir, ".scope-gids")
}

/**
 * At startup: close the Zoekt folders to each job. Only the server and
 * zoekt-webserver, in the same container, read them.
 */
export async function closeZoektDirs(
  dirs: string[] = [ZOEKT_INDEX_DIR, ZOEKT_HOT_DIR],
): Promise<void> {
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o700)
  }
}

const scopeQueues = new Map<string, Promise<unknown>>()

/**
 * Make the layout of the repository scope `<orgId>/<repoId>` and give it its
 * scope gid. Return the scope gid, or `undefined` when codesearch does not run
 * as root (host dev, or the CDK task before it runs as root): then only the
 * modes are set, and no job can run in the sandbox.
 *
 * Calls for one scope run one at a time, so that both scope folders get the
 * same gid: the clone phase of one checkout key and the indexer job of
 * another key of the same repository can run at the same time.
 */
export async function prepareRepositoryScope(
  orgId: string,
  repoId: string,
  roots: ScopeRoots = DEFAULT_ROOTS,
): Promise<number | undefined> {
  const key = join(roots.repoCacheDir, orgId, repoId)
  const previous = scopeQueues.get(key) ?? Promise.resolve()
  const current = previous
    .catch(() => undefined)
    .then(() => prepareScope(roots, orgId, repoId))
  scopeQueues.set(key, current)
  try {
    return await current
  } finally {
    if (scopeQueues.get(key) === current) scopeQueues.delete(key)
  }
}

async function prepareScope(
  roots: ScopeRoots,
  orgId: string,
  repoId: string,
): Promise<number | undefined> {
  const asRoot = process.getuid?.() === 0
  const repoScope = join(roots.repoCacheDir, orgId, repoId)
  const cacheScope = join(roots.indexerCacheDir, orgId, repoId)
  await mkdir(repoScope, { recursive: true })
  await mkdir(cacheScope, { recursive: true })

  await mkdir(join(cacheScope, "jobs"), { recursive: true })

  const gid = asRoot
    ? await claimScopeGid(
        scopeGidDir(roots),
        orgId,
        repoId,
        (await scopeGidOf(repoScope)) ?? (await scopeGidOf(cacheScope)),
      )
    : undefined
  const set = async (path: string, mode: number, group = 0) => {
    const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    if (stats === undefined) return
    if (!stats.isDirectory()) throw new Error(`${path} is not a folder`)
    if (asRoot) await lchown(path, 0, group)
    await chmod(path, mode)
  }

  for (const root of [roots.repoCacheDir, roots.indexerCacheDir]) {
    await set(root, 0o711)
    await set(join(root, orgId), 0o711)
  }
  for (const scope of [repoScope, cacheScope]) await set(scope, 0o710, gid)
  await set(join(repoScope, "shared.git"), 0o700)
  await set(join(repoScope, "checkouts"), 0o710, gid)
  await set(join(cacheScope, "jobs"), 0o710, gid)
  return gid
}

/** The scope gid that a scope folder already has, if it has one. */
async function scopeGidOf(path: string): Promise<number | undefined> {
  const { gid } = await lstat(path)
  return gid >= SCOPE_GID_MIN && gid <= SCOPE_GID_MAX ? gid : undefined
}

/**
 * Make the marker of `gid` with `O_EXCL`. True when this call made it, false
 * when the marker was there. The marker is never removed.
 */
async function markScopeGid(
  scopeGidDir: string,
  gid: number,
): Promise<boolean> {
  await mkdir(scopeGidDir, { recursive: true, mode: 0o700 })
  await lchown(scopeGidDir, 0, 0)
  await chmod(scopeGidDir, 0o700)
  try {
    await writeFile(join(scopeGidDir, String(gid)), "", {
      flag: "wx",
      mode: 0o600,
    })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return false
  }
}

/**
 * The one gid of a scope, also when two codesearch tasks on one data volume
 * prepare it at the same time. The claim of the scope is made with `link`,
 * which fails when the claim is there: the first claim wins, and each task
 * uses the gid that it holds. Without a claim, the gid that the scope folders
 * hold (`held`) is claimed, so a lost registry keeps the gids on disk; else a
 * new gid.
 */
async function claimScopeGid(
  gidDir: string,
  orgId: string,
  repoId: string,
  held: number | undefined,
): Promise<number> {
  const claim = join(gidDir, "scopes", orgId, repoId)
  const claimed = await readClaim(claim)
  if (claimed !== undefined) {
    await markScopeGid(gidDir, claimed)
    return claimed
  }
  let gid = held
  if (gid === undefined) gid = await newScopeGid(gidDir)
  else await markScopeGid(gidDir, gid)
  await mkdir(join(gidDir, "scopes", orgId), { recursive: true, mode: 0o700 })
  const staged = `${claim}.${randomUUID()}.tmp`
  await writeFile(staged, `${gid}\n`, { flag: "wx", mode: 0o600 })
  try {
    await link(staged, claim)
    return gid
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const winner = await readClaim(claim)
    if (winner === undefined) throw new Error(`no scope gid in ${claim}`)
    return winner
  } finally {
    await rm(staged, { force: true })
  }
}

/** The gid of a claim, or undefined when there is no claim. */
async function readClaim(claim: string): Promise<number | undefined> {
  const text = await readFile(claim, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    },
  )
  if (text === undefined) return undefined
  const gid = Number(text.trim())
  if (!Number.isInteger(gid) || gid < SCOPE_GID_MIN || gid > SCOPE_GID_MAX)
    throw new Error(`${claim} holds no scope gid`)
  return gid
}

/**
 * A gid that no scope had before. Its marker is made with `O_EXCL`, so two
 * codesearch tasks on one data volume never give the same gid.
 */
async function newScopeGid(scopeGidDir: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const gid = randomInt(SCOPE_GID_MIN, SCOPE_GID_MAX + 1)
    if (await markScopeGid(scopeGidDir, gid)) return gid
  }
  throw new Error("no free scope gid after 100 attempts")
}

/**
 * At startup, before a job runs: prepare each scope on disk. This closes the
 * scopes from before this layout, and it gives back the marker of each gid
 * that a scope folder holds.
 */
export async function closeRepositoryScopes(
  roots: ScopeRoots = DEFAULT_ROOTS,
): Promise<void> {
  const scopes = new Set<string>()
  for (const root of [roots.repoCacheDir, roots.indexerCacheDir]) {
    for (const scope of await repositoryScopes(root)) scopes.add(scope)
  }
  for (const scope of [...scopes].sort()) {
    const [orgId, repoId] = scope.split("/") as [string, string]
    await prepareRepositoryScope(orgId, repoId, roots)
  }
}

/**
 * The scopes `<orgId>/<repoId>` that have a folder in a cache root. A name that
 * starts with `.` is not an org id: `.scope-gids` holds the gid markers.
 */
export async function repositoryScopes(root: string): Promise<string[]> {
  const scopes: string[] = []
  for (const org of await folders(root)) {
    for (const repo of await folders(join(root, org)))
      scopes.push(`${org}/${repo}`)
  }
  return scopes
}

/** The folders in `path` whose names do not start with `.`. */
async function folders(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return []
      throw error
    },
  )
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
}
