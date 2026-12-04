import { indexerScopeDir, repositoryScopeDir } from "../../config/paths.js"
import { removeTree } from "../indexing/indexerCache.js"
import {
  deleteRepositoryArtifacts,
  writableShardStore,
} from "../store/shardStore.js"
import { purgeZoektShardsOfRepository } from "../zoekt/pinManager.js"

/**
 * Removes the git checkout cache, the indexer cache and the Zoekt index shards
 * of each checkout of a repository, and its artifacts in the shard store
 * (fail-closed: an S3 error throws). The pins, hot links, local manifest
 * copies and cold shards of each Zoekt Name go under the lock of that Name.
 */
export async function purgeRepositoryFromDisk(params: {
  orgId: string
  repoId: string
}): Promise<void> {
  const { orgId, repoId } = params

  // The S3 copies go first: a pin in between still finds the local shards
  // and fetches nothing, and a failed S3 delete fails the purge.
  const store = writableShardStore()
  if (store) await deleteRepositoryArtifacts(store, { orgId, repoId })

  try {
    // The clone, the checkouts and the job folders of its indexer runs, then
    // the indexer cache. A job folder or a Go module cache can be read-only
    // or owned by a job uid, so `removeTree` takes the tree first. The
    // marker of its scope gid stays, so no other repository gets that gid
    // (scopeLayout.ts).
    await removeTree(repositoryScopeDir(orgId, repoId))
    await removeTree(indexerScopeDir(orgId, repoId))
  } finally {
    // A failed cache removal does not keep the shards of the repository.
    await purgeZoektShardsOfRepository({ orgId, repoId })
  }
}
