import { rm } from "node:fs/promises"

import type { Serve } from "bun"

import { createApp } from "./app/app.js"
import { parseEnv } from "./config/env.js"
import {
  CACHE_LAYOUT_MARKER,
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  ZOEKT_INDEX_DIR,
  zoektStagingDirFromIndexDir,
} from "./config/paths.js"
import { removeIndexerJobDirs } from "./domain/indexing/indexerCache.js"
import { resetCacheForLayout } from "./domain/repositories/layoutReset.js"
import { closeZoektDirs } from "./domain/repositories/scopeLayout.js"
import { isShardStoreReadOnly, shardStore } from "./domain/store/shardStore.js"
import { flushEvlog, initEvlog } from "./observability/logger.js"
import { initOtel, shutdownOtel } from "./observability/otel.js"

const env = parseEnv(process.env as Record<string, string | undefined>)
initOtel()
initEvlog()
// Before the server takes a request: no read or index uses the cache yet.
await resetCacheForLayout({
  markerPath: CACHE_LAYOUT_MARKER,
  dirs: [REPO_CACHE_DIR, ZOEKT_INDEX_DIR],
})
// A stopped Zoekt phase leaves its staging directory behind.
await rm(zoektStagingDirFromIndexDir(ZOEKT_INDEX_DIR), {
  recursive: true,
  force: true,
})
// A crash leaves the temp directories of its indexer runs behind.
await removeIndexerJobDirs(INDEXER_CACHE_DIR)
// No job of the checkout sandbox can stat or list a Zoekt shard (ADR-079).
await closeZoektDirs()
// Fails the start on a malformed CODESEARCH_SHARD_STORE or
// CODESEARCH_SHARD_STORE_READ_ONLY.
shardStore()
isShardStoreReadOnly()
const app = createApp(env)

async function shutdownResources() {
  try {
    await Promise.all([flushEvlog(), shutdownOtel()])
  } finally {
    process.exit(0)
  }
}

process.once("SIGINT", () => {
  void shutdownResources()
})

process.once("SIGTERM", () => {
  void shutdownResources()
})

export default {
  port: env.PORT,
  fetch: app.fetch,
} satisfies Serve.Options<undefined>
