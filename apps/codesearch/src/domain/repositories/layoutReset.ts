import { constants } from "node:fs"
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative } from "node:path"

import {
  checkoutLocksDir,
  DATA_TOKEN,
  indexerCacheDirOf,
  layoutFilePath,
  ON_DATA_VOLUME,
  OPERATOR_DATA_PATHS,
  REPO_CACHE_DIR,
  scopeKeyPath,
  STAGED_SCOPE_KEY,
  volumeLockPath,
  ZOEKT_INDEX_DIR,
  zoektHotDirFromIndexDir,
} from "../../config/paths.js"
import { log } from "../../observability/logger.js"
import { removeTree } from "../indexing/indexerCache.js"
import { giveBackToRoot } from "../sandbox/ownership.js"
import {
  isScopeName,
  repositoryScopes,
  scopeClaimsDir,
  scopeGidDir,
} from "./scopeLayout.js"

/**
 * The cache layout of this release: one shared clone for each repository,
 * with a worktree for each checkout, and no Workspace checkouts (layout 2);
 * the scope folders have names that a job cannot derive (layout 3). The
 * reset to layout 3 is the clean start of all the data that a job could
 * write before.
 */
const CACHE_LAYOUT = 3

/**
 * At startup, before the server takes a request. Once for each layout: the
 * clean start, which empties all of the data volume, and the Zoekt folders
 * when they are outside it. With an operator path for the repository cache
 * (`ON_DATA_VOLUME` false), its parent can hold other data, so the reset
 * empties only the folders of codesearch. At each start: the cache roots
 * keep only the scope folders and the files of codesearch
 * (`removeForeignEntries`).
 *
 * An operator data path (`operatorPaths`) can hold the data of an older
 * release, and no file there can prove which release wrote it. Thus the
 * start needs `CODESEARCH_DATA_TOKEN`, a value that no older writer knew,
 * and refuses to start without it. A layout file without that token gets
 * the full reset.
 *
 * The reset keeps only the files that a running task can hold: the volume
 * lock, the checkout locks, a staged scope key and a staged gid claim. It removes the scope key:
 * no task of layout 3 wrote a key before the reset, so a key there is from
 * an earlier writer. It keeps the Zoekt folders and empties them, because
 * `zoekt-webserver` already watches the hot folder.
 */
export async function resetDataForLayout(
  paths: {
    repoCacheDir: string
    zoektIndexDir: string
    onDataVolume: boolean
    /** An operator sets a data path (`OPERATOR_DATA_PATHS`). */
    operatorPaths: boolean
    /** Default: `indexerCacheDirOf(repoCacheDir)`. */
    indexerCacheDir?: string
    /** `CODESEARCH_DATA_TOKEN` (`resetCacheForLayout`). */
    token: string | undefined
  } = {
    repoCacheDir: REPO_CACHE_DIR,
    zoektIndexDir: ZOEKT_INDEX_DIR,
    onDataVolume: ON_DATA_VOLUME,
    operatorPaths: OPERATOR_DATA_PATHS,
    token: DATA_TOKEN,
  },
): Promise<{ reset: boolean }> {
  const { token } = paths
  if (token !== undefined && !/^\S+$/.test(token))
    throw new Error(
      "CODESEARCH_DATA_TOKEN is empty or has whitespace. Set one word, for example from `openssl rand -hex 16`.",
    )
  if (paths.operatorPaths && !token) {
    const message =
      "REPO_CACHE_DIR or ZOEKT_INDEX_DIR is set, but CODESEARCH_DATA_TOKEN is not. Set CODESEARCH_DATA_TOKEN to a value that no older release of codesearch knew (see the upgrade guide)."
    log.error({ step: "codesearch.cache_layout_reset_refused", message })
    throw new Error(message)
  }
  const roots = {
    repoCacheDir: paths.repoCacheDir,
    indexerCacheDir:
      paths.indexerCacheDir ?? indexerCacheDirOf(paths.repoCacheDir),
  }
  const dataDir = dirname(paths.repoCacheDir)
  const zoektDirs = [
    paths.zoektIndexDir,
    zoektHotDirFromIndexDir(paths.zoektIndexDir),
  ]
  const kept = [
    volumeLockPath(paths.repoCacheDir),
    checkoutLocksDir(paths.repoCacheDir),
  ]
  const claims = scopeClaimsDir(roots)
  // At each start, also when the layout file is current: the removals below
  // walk these folders.
  await refuseSymlinks([
    roots.repoCacheDir,
    roots.indexerCacheDir,
    scopeGidDir(roots),
    claims,
    ...zoektDirs,
  ])
  await removeIfNotFolder(checkoutLocksDir(paths.repoCacheDir))
  await removeLockEntriesButFiles(checkoutLocksDir(paths.repoCacheDir))
  const result = await resetCacheForLayout({
    markerPath: layoutFilePath(paths.repoCacheDir),
    token,
    dirs: paths.onDataVolume
      ? [
          dataDir,
          ...zoektDirs.filter((dir) => relative(dataDir, dir).startsWith("..")),
        ]
      : [roots.repoCacheDir, roots.indexerCacheDir, ...zoektDirs],
    // A staged key or claim is a file of the start of a task. No task of
    // layout 3 links a staged file that another writer made.
    keep: (path) =>
      kept.includes(path) ||
      (dirname(path) === paths.repoCacheDir &&
        STAGED_SCOPE_KEY.test(basename(path))) ||
      (dirname(path) === claims && isStagedClaim(basename(path))),
    within: [...kept, claims, ...zoektDirs],
  })
  await removeForeignEntries(roots)
  return result
}

/**
 * Removes each entry of the cache roots that codesearch does not make: in
 * the repository cache, each entry but the scope folders, the key (and a
 * staged key), the layout file and the checkout locks; in the indexer cache,
 * each entry but the scope folders and the gid registry; and each gid claim
 * whose name is not a scope name or a staged claim. A defense in depth
 * against an entry that a job or an operator left in a cache root.
 */
async function removeForeignEntries(roots: {
  repoCacheDir: string
  indexerCacheDir: string
}): Promise<void> {
  await removeIfNotFolder(checkoutLocksDir(roots.repoCacheDir))
  await removeEntriesExcept(
    roots.repoCacheDir,
    (name) =>
      STAGED_SCOPE_KEY.test(name) ||
      [
        scopeKeyPath(roots.repoCacheDir),
        layoutFilePath(roots.repoCacheDir),
        checkoutLocksDir(roots.repoCacheDir),
      ].includes(join(roots.repoCacheDir, name)),
  )
  await removeEntriesExcept(
    roots.indexerCacheDir,
    (name) => join(roots.indexerCacheDir, name) === scopeGidDir(roots),
  )
  const claims = scopeClaimsDir(roots)
  for (const name of await readdir(claims).catch(() => [] as string[]))
    if (!isScopeName(name) && !isStagedClaim(name))
      await removeTree(join(claims, name))
}

/**
 * An older writer can leave a data directory as a symlink to another folder,
 * and an operator can set one. Codesearch never follows it: it refuses to
 * start, and it deletes nothing.
 */
async function refuseSymlinks(dirs: string[]): Promise<void> {
  for (const dir of dirs)
    if ((await lstat(dir).catch(() => undefined))?.isSymbolicLink()) {
      const message = `The data directory ${dir} is a symlink. Set the path of the folder itself (see the upgrade guide).`
      log.error({ step: "codesearch.cache_layout_reset_refused", message })
      throw new Error(message)
    }
}

/**
 * Empties the Zoekt hot folder at each start, so that zoekt-webserver loads
 * no stale pin. Root has no DAC override (ADR-079, decision 2): it takes the
 * folder first, as the reset does, and removes each entry through the
 * wrapper. The folder stays: zoekt-webserver watches it.
 */
export async function emptyZoektHotDir(
  dir = zoektHotDirFromIndexDir(ZOEKT_INDEX_DIR),
): Promise<void> {
  await refuseSymlinks([dir])
  const names = await readFolder(dir)
  if (names.length > 0) await openForRemoval(dir)
  for (const name of names) await removeTree(join(dir, name))
}

/**
 * Removes a kept folder of codesearch that is not a real folder: an older
 * writer can leave a symlink there, and the root `flock` of a checkout lock
 * would then make files in its target.
 */
async function removeIfNotFolder(path: string): Promise<void> {
  const stats = await lstat(path).catch(() => undefined)
  if (stats && !stats.isDirectory()) await removeTree(path)
}

/**
 * Removes each entry of the checkout locks folder that is not a regular file.
 * The reset keeps the folder as it is (another task can hold a lock in it),
 * and root opens each lock file for its `flock`: a symlink there would make
 * it open its target.
 */
async function removeLockEntriesButFiles(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const stats = await lstat(join(dir, name)).catch(() => undefined)
    if (stats && !stats.isFile()) await removeTree(join(dir, name))
  }
}

/** A staged claim (`<scope name>.<uuid>.tmp`) is a claim of another task. */
function isStagedClaim(name: string): boolean {
  return /^[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$/.test(name)
}

/** Removes each entry of `root` but the scope folders and the `kept` names. */
async function removeEntriesExcept(
  root: string,
  kept: (name: string) => boolean,
): Promise<void> {
  const scopes = new Set(await repositoryScopes(root))
  for (const name of await readdir(root).catch(() => [] as string[]))
    if (!scopes.has(name) && !kept(name)) await removeTree(join(root, name))
}

/**
 * Empties the data directories once, when the layout file is missing or
 * names an older layout, and then writes the layout file. It deletes each
 * entry in `dirs` (the old layout file too) but a `keep` path. It never
 * deletes a directory of `dirs`, a `within` folder, a folder that holds a
 * `within` path, or a path outside `dirs`; it empties such a
 * folder. The backend indexes each published repository again (the hourly
 * checkout collection finds the missing checkout). A crash before the
 * layout file is written empties the directories again on the next start.
 */
export async function resetCacheForLayout(input: {
  markerPath: string
  /**
   * A value of the deploy that no older writer of the data could know (the
   * CDK gives the ID of the access point of the data location). The layout
   * file holds it, and a layout file without it is not trusted: the reset
   * runs. No token: the layout number alone counts.
   */
  token?: string
  dirs: string[]
  /** The paths that stay: a lock file that a holder has open. */
  keep?: (path: string) => boolean
  /** The folders that stay and are emptied, and the paths to keep. */
  within?: string[]
}): Promise<{ reset: boolean }> {
  const marker = await readFile(input.markerPath, "utf8").catch(() => "")
  const [word = "", markerToken] = marker.trim().split(/\s+/)
  // `layout-<n>`: a release before the sandbox reads the layout file with
  // `parseInt`, which gives no number for it. After a rollback, that release
  // thus empties its cache and writes its own layout (2), and the next start
  // of this release does the full reset. A bare number is the format of
  // such a release (layout 2 at most).
  const layout = Number(/^layout-(\d+)$/.exec(word)?.[1] ?? 0)
  // With a token, a layout file without it is from an older writer: reset.
  const trusted = !input.token || markerToken === input.token
  // A layout above the layout of this code is not from a release of
  // codesearch: an older writer made it.
  if (trusted && layout > CACHE_LAYOUT)
    throw new Error(
      `${input.markerPath} names layout ${layout}, above the layout ${CACHE_LAYOUT} of this release`,
    )
  if (trusted && layout === CACHE_LAYOUT) return { reset: false }
  for (const dir of input.dirs)
    if (!isAbsolute(dir) || dir === parse(dir).root)
      throw new Error(
        `Cache directory must be an absolute non-root path: ${dir}`,
      )
  await refuseSymlinks(input.dirs)
  const resolved = await Promise.all(
    input.dirs.map((dir) => realpath(dir).catch(() => dir)),
  )
  for (const [i, a] of resolved.entries())
    for (const [j, b] of resolved.entries()) {
      const inside = relative(a, b)
      if (i !== j && inside !== "" && !inside.startsWith(".."))
        throw nestedError(input.dirs[i], input.dirs[j])
    }
  const keep = input.keep ?? (() => false)
  const within = input.within ?? []
  const holdsKept = (path: string) =>
    within.some((kept) => {
      const inside = relative(path, kept)
      return !inside.startsWith("..") && !isAbsolute(inside)
    })
  const empty = async (dir: string): Promise<number> => {
    const names = await readFolder(dir)
    if (names.length > 0) await openForRemoval(dir)
    for (const name of names) {
      const path = join(dir, name)
      if (keep(path)) continue
      // A symlink is deleted, not followed: `rm` deletes a symlink, not its
      // target.
      const folder = await lstat(path).then(
        (stats) => stats.isDirectory(),
        () => false,
      )
      if (folder && holdsKept(path)) await empty(path)
      else await removeTree(path)
    }
    return names.length
  }
  const cleared: Record<string, number> = {}
  for (const dir of input.dirs) cleared[dir] = await empty(dir)
  await mkdir(dirname(input.markerPath), { recursive: true })
  await writeFile(
    input.markerPath,
    `${[`layout-${CACHE_LAYOUT}`, input.token].filter(Boolean).join(" ")}\n`,
  )
  log.info({
    step: "codesearch.cache_layout_reset",
    message: `Emptied the cache for layout ${CACHE_LAYOUT}: ${Object.entries(
      cleared,
    )
      .map(([dir, count]) => `${count} entries in ${dir}`)
      .join(", ")}`,
    layout: CACHE_LAYOUT,
  })
  return { reset: true }
}

/**
 * Takes a folder that the reset empties: root becomes its owner, with write
 * and search access. An older writer or an operator can leave a folder that
 * root can read but not change without DAC override (mode 0500 of root, or
 * mode 0755 of another uid). It acts through a descriptor opened with no
 * symlink followed.
 */
async function openForRemoval(dir: string): Promise<void> {
  if (process.getuid?.() !== 0) return
  const handle = await open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    const stats = await handle.stat()
    if (stats.uid !== 0 || stats.gid !== 0) await handle.chown(0, 0)
    if ((stats.mode & 0o700) !== 0o700 || stats.uid !== 0)
      await handle.chmod((stats.mode & 0o777) | 0o700)
  } finally {
    await handle.close()
  }
}

/**
 * The entries of a folder that the reset empties. A missing folder has none.
 * Root has no DAC override (ADR-079, decision 2): an older writer can leave
 * a folder that root cannot read, so the wrapper gives it back to root and
 * takes it first.
 */
async function readFolder(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return []
    if ((code !== "EACCES" && code !== "EPERM") || process.getuid?.() !== 0)
      throw error
    await giveBackToRoot([dir])
    return readdir(dir)
  }
}

function nestedError(outer: string | undefined, inner: string | undefined) {
  const message = `Cache directory ${inner} is inside ${outer}, so the reset would delete both. Set the data directories to separate paths.`
  log.error({ step: "codesearch.cache_layout_reset_refused", message })
  return new Error(message)
}
