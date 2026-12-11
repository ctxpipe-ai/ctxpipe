import { lstat, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { ZOEKT_HOT_DIR, ZOEKT_INDEX_DIR } from "../../config/paths.js"
import {
  deleteCheckoutArtifacts,
  isShardStoreReadOnly,
  listCheckoutArtifacts,
  writableShardStore,
} from "../store/shardStore.js"
import { localManifestPath, purgeZoektName } from "../zoekt/pinManager.js"
import {
  parseZoektShardBasename,
  zoektRepositoryName,
} from "../zoekt/shardPrefix.js"
import {
  checkoutFolderName,
  repoCheckoutPath,
  repoCheckoutsDir,
  repoSharedClonePath,
} from "./paths.js"
import {
  pruneWorktrees,
  removeCheckoutWorktree,
  withSharedClone,
} from "./worktrees.js"

const SHA = "[0-9a-f]{40}(?:[0-9a-f]{24})?"

/**
 * The checkout keys that garbage collection can delete: an immutable source
 * revision (`rev:<sha>`). The `default` checkout and other key shapes are
 * never deleted. The pattern also keeps each key a single safe path segment.
 */
export const COLLECTABLE_CHECKOUT_KEY = new RegExp(`^rev:${SHA}$`)

/**
 * Deletes one checkout key of a repository from disk: the clone directory,
 * its `.scip` files, the folder of its index run in a sandbox, and its Zoekt
 * shards (under the pin lock, so a search
 * cannot pin the shards again during the delete). It first deletes the
 * artifacts of the key in the shard store; an S3 error throws. A key that has no files
 * deletes nothing, so a second call is safe.
 */
export async function deleteCheckoutFromDisk(input: {
  orgId: string
  repoId: string
  checkoutKey: string
}): Promise<void> {
  if (!COLLECTABLE_CHECKOUT_KEY.test(input.checkoutKey))
    throw new Error(`Checkout key cannot be collected: ${input.checkoutKey}`)
  const checkoutsDir = repoCheckoutsDir(input.orgId, input.repoId)
  const folder = checkoutFolderName(input.checkoutKey)
  const names = await readdir(checkoutsDir).catch(() => [] as string[])
  const paths = names
    .filter(
      (name) =>
        name === folder ||
        name === `${folder}.index-run` ||
        (name.startsWith(`${folder}.`) && name.endsWith(".scip")),
    )
    .map((name) => join(checkoutsDir, name))
  const zoektName = zoektRepositoryName({
    orgId: input.orgId,
    repoId: input.repoId,
    checkoutKey: input.checkoutKey,
  })
  // The S3 copies go first and fail-closed, as in the repository purge.
  const store = writableShardStore()
  if (store) await deleteCheckoutArtifacts(store, input)
  const sharedPath = repoSharedClonePath(input.orgId, input.repoId)
  await withSharedClone(sharedPath, async () => {
    for (const path of paths)
      if (path.endsWith(".scip") || path.endsWith(".index-run"))
        await rm(path, { recursive: true, force: true })
      else await removeCheckoutWorktree({ sharedPath, checkoutPath: path })
  })
  await purgeZoektName(zoektName)
}

/** The checkout folder name of an entry in `checkouts/`: the name up to its first `.`. */
function checkoutFolderOfEntry(name: string): string {
  return name.split(".")[0] ?? name
}

async function entrySize(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null)
  if (!info) return 0
  if (!info.isDirectory()) return info.size
  const names = await readdir(path).catch(() => [] as string[])
  let total = 0
  for (const name of names) total += await entrySize(join(path, name))
  return total
}

/**
 * Deletes the files of one repository that no checkout row names, so that
 * no reader can reach them: a checkout directory, `.scip` file or index run
 * folder of a key with no row, a Zoekt shard of a key with no row, and a temporary file that
 * a stopped index build left, and the shard store artifacts of a key with
 * no row (an S3 error throws). It keeps the published key and each key in
 * `rowKeys`, and each file that changed in the last `minAgeMs`. The caller
 * holds the purge operation of the repository, so no index build of it runs.
 * It gives the count and the size of what it deleted, and whether the
 * published checkout directory is missing (after the cache layout reset or a
 * lost volume), so that the backend indexes the published revision again.
 */
export async function sweepRepositoryDisk(input: {
  orgId: string
  repoId: string
  rowKeys: ReadonlySet<string>
  publishedCheckoutKey: string
  minAgeMs: number
  now?: number
}): Promise<{
  deletedEntries: number
  deletedBytes: number
  publishedMissing: boolean
}> {
  const now = input.now ?? Date.now()
  const result = { deletedEntries: 0, deletedBytes: 0, publishedMissing: false }
  const keep = (key: string) =>
    input.rowKeys.has(key) || key === input.publishedCheckoutKey
  const oldEnough = async (path: string) => {
    const info = await lstat(path).catch(() => null)
    return Boolean(info && now - info.mtimeMs >= input.minAgeMs)
  }
  // The S3 copies of keys with no row go first, with the same age rule, as
  // in the purge: a failed S3 delete fails the sweep before a local delete.
  const store = writableShardStore()
  if (store) {
    const artifacts = await listCheckoutArtifacts(store, input)
    for (const [key, newestMs] of artifacts) {
      if (keep(key) || now - newestMs < input.minAgeMs) continue
      await deleteCheckoutArtifacts(store, { ...input, checkoutKey: key })
      result.deletedEntries += 1
    }
  }
  const sharedPath = repoSharedClonePath(input.orgId, input.repoId)
  const checkoutsDir = repoCheckoutsDir(input.orgId, input.repoId)
  // The folder names of the kept keys (`checkoutFolderName`).
  const keptFolders = new Set(
    [...input.rowKeys, input.publishedCheckoutKey].map(checkoutFolderName),
  )
  await withSharedClone(sharedPath, async () => {
    for (const name of await readdir(checkoutsDir).catch(
      () => [] as string[],
    )) {
      const path = join(checkoutsDir, name)
      const temporary = name.endsWith(".tmp")
      if (
        (!temporary && keptFolders.has(checkoutFolderOfEntry(name))) ||
        !(await oldEnough(path))
      )
        continue
      const size = await entrySize(path)
      // A stopped swap leaves a `.tmp` worktree directory; `pruneWorktrees`
      // below drops its registration.
      if (name.endsWith(".scip") || name.endsWith(".index-run") || temporary)
        await rm(path, { recursive: true, force: true })
      else await removeCheckoutWorktree({ sharedPath, checkoutPath: path })
      result.deletedEntries += 1
      result.deletedBytes += size
    }
    await pruneWorktrees(sharedPath)
    // A preview (read-only store) reads the production shards from S3 and
    // cannot clone production repositories: it never asks for a rebuild.
    result.publishedMissing =
      !isShardStoreReadOnly() &&
      !(await lstat(
        repoCheckoutPath(input.orgId, input.repoId, input.publishedCheckoutKey),
      ).catch(() => null))
  })

  // Zoekt shards: `<name>_v16.00000.zoekt`, its `.meta`, and a stopped
  // build's `<shard>.<n>.tmp`. The name of a key is the base name of the
  // repository plus `:checkout:<key>`, or the base name for `default`.
  const base = zoektRepositoryName({ orgId: input.orgId, repoId: input.repoId })
  const basePrefix = encodeURIComponent(base)
  const shardKey = (fileName: string): string | null => {
    const parsed = parseZoektShardBasename(fileName)
    if (!parsed) return null
    const { zoektName: name, temporary } = parsed
    if (temporary)
      return name === base || name.startsWith(`${base}:checkout:`) ? "" : null
    if (name === base) return "default"
    return name.startsWith(`${base}:checkout:`)
      ? name.slice(`${base}:checkout:`.length)
      : null
  }
  for (const name of await readdir(ZOEKT_INDEX_DIR).catch(
    () => [] as string[],
  )) {
    if (!name.startsWith(basePrefix)) continue
    const key = shardKey(name)
    // "" is a temporary file of this repository: no row keeps it.
    if (key === null || (key !== "" && keep(key))) continue
    const path = join(ZOEKT_INDEX_DIR, name)
    if (!(await oldEnough(path))) continue
    const size = (await lstat(path).catch(() => null))?.size ?? 0
    await rm(join(ZOEKT_HOT_DIR, name), { force: true })
    // The local manifest copy says the cold shards are the uploaded ones.
    const parsed = parseZoektShardBasename(name)
    if (parsed && !parsed.temporary)
      await rm(localManifestPath(ZOEKT_INDEX_DIR, parsed.zoektName), {
        force: true,
      })
    await rm(path, { force: true })
    result.deletedEntries += 1
    result.deletedBytes += size
  }

  return result
}
