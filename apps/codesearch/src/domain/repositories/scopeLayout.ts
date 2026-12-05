/**
 * The folder layout of the repository scopes (ADR-079, CTX-1893). A sandboxed
 * job runs as a job uid whose one supplementary group is the scope gid of its
 * repository. Landlock does not control `stat` and `readlink`, so the folder
 * modes make the folders of the other scopes closed to the job:
 *
 * - The cache roots are `root:root 0711`: a job can pass through them, but it
 *   cannot list them.
 * - The scope folders in the repository cache and in the indexer cache are
 *   `root:<scope gid> 0710`. Their name is the scope name of the repository
 *   (`scopeName`), which a job cannot compute for another scope. Only a job
 *   of that scope can pass through them. A job of another scope gets EACCES
 *   on each path below them, so it cannot `stat` or `readlink` a known path
 *   there.
 * - `checkouts` and `jobs` (the job folders, beside the checkouts) in a scope
 *   are `root:<scope gid> 0710`, and the shared clone is `root:root 0700`.
 * - The Zoekt folders are closed to each job (`0700`).
 *
 * Each scope gets a gid that no other scope ever gets, also after its folders
 * are removed: the marker of the gid stays, so no new scope gets the group of
 * files that an old scope left. The markers are in the indexer cache. The
 * layout reset empties the full data volume, the markers too, together with
 * each file that holds an old gid. A scope keeps the gid that its folders
 * hold only when no other scope has it; else it gets a new gid.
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
  scopeDirs,
  scopeName,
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

export const DEFAULT_ROOTS: ScopeRoots = {
  repoCacheDir: REPO_CACHE_DIR,
  indexerCacheDir: INDEXER_CACHE_DIR,
}

/**
 * The gid registry in the indexer cache: a marker `<gid>` for each gid that
 * was given, and a claim `scopes/<scope name>` that holds the gid of each
 * scope. No scope name starts with `.`, so no scope uses this name.
 */
export function scopeGidDir(roots: ScopeRoots): string {
  return join(roots.indexerCacheDir, ".scope-gids")
}

/** The claims of the scope gids: one file for each scope name. */
export function scopeClaimsDir(roots: ScopeRoots): string {
  return join(scopeGidDir(roots), "scopes")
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

/**
 * Make the layout of the scope of repository `repoId` of `orgId` and give it its
 * scope gid. Return the scope gid, or `undefined` when codesearch does not run
 * as root (host dev, or the CDK task before it runs as root): then only the
 * modes are set, and no job can run in the sandbox.
 *
 * Two calls for one scope can run at the same time, also in two tasks: the
 * claim of the gid gives both the same gid, and the other steps give the
 * same result when they run twice.
 */
export async function prepareRepositoryScope(
  orgId: string,
  repoId: string,
  roots: ScopeRoots = DEFAULT_ROOTS,
): Promise<number | undefined> {
  return prepareScope(scopeName(orgId, repoId, roots.repoCacheDir), roots)
}

async function prepareScope(
  name: string,
  roots: ScopeRoots,
): Promise<number | undefined> {
  const asRoot = process.getuid?.() === 0
  const { repoScope, cacheScope, checkouts, jobs, sharedClone } = scopeDirs(
    name,
    roots,
  )
  await mkdir(cacheScope, { recursive: true })
  await mkdir(checkouts, { recursive: true })
  await mkdir(jobs, { recursive: true })

  const gid = asRoot ? await claimScopeGid(roots, name) : undefined
  const set = async (path: string, mode: number, group = 0) => {
    const stats = await lstatOrUndefined(path)
    if (stats === undefined) return
    if (!stats.isDirectory()) throw new Error(`${path} is not a folder`)
    if (asRoot) await lchown(path, 0, group)
    await chmod(path, mode)
  }

  for (const root of [roots.repoCacheDir, roots.indexerCacheDir])
    await set(root, 0o711)
  for (const scope of [repoScope, cacheScope]) await set(scope, 0o710, gid)
  await set(sharedClone, 0o700)
  await set(checkouts, 0o710, gid)
  await set(jobs, 0o710, gid)
  return gid
}

/** The scope gid that the scope folders already hold, if they hold one. */
async function heldScopeGid(
  roots: ScopeRoots,
  name: string,
): Promise<number | undefined> {
  for (const path of [
    scopeDirs(name, roots).repoScope,
    scopeDirs(name, roots).cacheScope,
  ]) {
    const gid = (await lstatOrUndefined(path))?.gid ?? 0
    if (gid >= SCOPE_GID_MIN && gid <= SCOPE_GID_MAX) return gid
  }
  return undefined
}

async function lstatOrUndefined(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

/**
 * Make the marker of `gid` with `O_EXCL`. True when this call made it, false
 * when the marker was there. The marker is never removed.
 */
async function markScopeGid(gidDir: string, gid: number): Promise<boolean> {
  await mkdir(gidDir, { recursive: true, mode: 0o700 })
  await lchown(gidDir, 0, 0)
  await chmod(gidDir, 0o700)
  try {
    await writeFile(join(gidDir, String(gid)), "", {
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
 * The one gid of a scope: its claim, else the gid that its folders hold, else
 * a new gid (`restoreScopeGid`, `linkClaim`).
 */
async function claimScopeGid(roots: ScopeRoots, name: string): Promise<number> {
  const gidDir = scopeGidDir(roots)
  return (
    (await restoreScopeGid(roots, name)) ??
    (await linkClaim(roots, name, await newScopeGid(gidDir)))
  )
}

/**
 * The gid of the claim of a scope, or the gid that its folders hold, or
 * undefined. A held gid is claimed only when this call makes its marker, so
 * a lost registry keeps the gids on disk, and a gid whose marker is there
 * (the gid of another scope, after a restore that keeps the groups) is not
 * taken twice.
 */
async function restoreScopeGid(
  roots: ScopeRoots,
  name: string,
): Promise<number | undefined> {
  const gidDir = scopeGidDir(roots)
  const claimed = await readClaim(join(scopeClaimsDir(roots), name))
  if (claimed !== undefined) {
    // A lost marker comes back, so no new scope gets this gid.
    await markScopeGid(gidDir, claimed)
    return claimed
  }
  const held = await heldScopeGid(roots, name)
  if (held === undefined || !(await markScopeGid(gidDir, held)))
    return undefined
  return linkClaim(roots, name, held)
}

/**
 * Make the claim of a scope for `gid` with `link`, which fails when the claim
 * is there: when two codesearch tasks on one data volume claim a scope at the
 * same time, the first claim wins, and both use its gid.
 */
async function linkClaim(
  roots: ScopeRoots,
  name: string,
  gid: number,
): Promise<number> {
  const claims = scopeClaimsDir(roots)
  const claim = join(claims, name)
  await mkdir(claims, { recursive: true, mode: 0o700 })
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
async function newScopeGid(gidDir: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const gid = randomInt(SCOPE_GID_MIN, SCOPE_GID_MAX + 1)
    if (await markScopeGid(gidDir, gid)) return gid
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
  const found = new Set<string>()
  for (const root of [roots.repoCacheDir, roots.indexerCacheDir]) {
    for (const name of await repositoryScopes(root)) found.add(name)
  }
  const scopes = [...found].sort()
  if (process.getuid?.() === 0) {
    // First the gids of all claims, then the gids that the folders of the
    // scopes without a claim hold, get their markers back. Thus no scope
    // takes the gid of a claim of another scope, and no new gid of the last
    // pass is one of them.
    const gidDir = scopeGidDir(roots)
    const claims = scopeClaimsDir(roots)
    for (const name of await readdir(claims).catch(() => [] as string[])) {
      if (!isScopeName(name)) continue
      const claimed = await readClaim(join(claims, name))
      if (claimed !== undefined) await markScopeGid(gidDir, claimed)
    }
    for (const name of scopes) await restoreScopeGid(roots, name)
  }
  for (const name of scopes) await prepareScope(name, roots)
}

/** True when `name` has the form of a scope name (`scopeName`): 64 hex digits. */
export function isScopeName(name: string): boolean {
  return /^[0-9a-f]{64}$/.test(name)
}

/**
 * The names of the repository scopes that have a folder in a cache root.
 * Another entry (`.scope-gids`, `.scope-key`, the layout file) is no scope.
 */
export async function repositoryScopes(root: string): Promise<string[]> {
  return (await folders(root)).filter((name) => isScopeName(name))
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
