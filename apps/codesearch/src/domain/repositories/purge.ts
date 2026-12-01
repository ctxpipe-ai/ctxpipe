import { rm } from "node:fs/promises"
import { join } from "node:path"

import { REPO_CACHE_DIR } from "../../config/paths.js"
import { removeTree } from "../indexing/indexerCache.js"
import {
  deleteRepositoryArtifacts,
  writableShardStore,
} from "../store/shardStore.js"
import { purgeZoektShardsForRepo } from "../zoekt/pinManager.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import { indexerScopeDir } from "./paths.js"

/**
 * Removes the git checkout cache, the indexer cache and the Zoekt index shards
 * of a repository, and its artifacts in the shard store (fail-closed: an S3
 * error throws).
 * Hot symlinks/pin state and cold shard files are removed under one lock.
 */
export async function purgeRepositoryFromDisk(params: {
  orgId: string
  repoId: string
  repoName: string
  zoektRepoId: number
}): Promise<void> {
  const { orgId, repoId, zoektRepoId } = params

  // The S3 copies go first: a pin in between still finds the local shards
  // and fetches nothing, and a failed S3 delete fails the purge.
  const store = writableShardStore()
  if (store) await deleteRepositoryArtifacts(store, { orgId, repoId })

  const repoRoot = join(REPO_CACHE_DIR, orgId, repoId)
  await rm(repoRoot, { recursive: true, force: true })

  try {
    // The caches and job folders of its indexers. A Go module cache is
    // read-only, so `removeTree` makes it writable when codesearch is not
    // root. The marker of its scope gid stays, so no other repository gets
    // that gid (scopeLayout.ts).
    await removeTree(indexerScopeDir(orgId, repoId))
  } finally {
    // A failed cache removal does not keep the shards of the repository.
    await purgeZoektShardsForRepo({
      zoektRepoId,
      zoektName: zoektRepositoryName({ orgId, repoId }),
    })
  }
}
