import { readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { Serve } from "bun"

import { createApp } from "./app/app.js"
import { parseEnv } from "./config/env.js"
import {
  CACHE_LAYOUT_MARKER,
  REPO_CACHE_DIR,
  START_DONE_PATH,
  ZOEKT_HOT_DIR,
  ZOEKT_INDEX_DIR,
  zoektStagingDirFromIndexDir,
} from "./config/paths.js"
import {
  removeIndexerJobDirs,
  removeTree,
} from "./domain/indexing/indexerCache.js"
import { resetCacheForLayout } from "./domain/repositories/layoutReset.js"
import {
  closeRepositoryScopes,
  closeZoektDirs,
} from "./domain/repositories/scopeLayout.js"
import {
  SandboxStoppingError,
  stopSandbox,
  startUnderVolumeLock,
} from "./domain/sandbox/checkoutSandbox.js"
import { runSandboxStartSelfTest } from "./domain/sandbox/startSelfTest.js"
import { isShardStoreReadOnly, shardStore } from "./domain/store/shardStore.js"
import { flushEvlog, initEvlog, log } from "./observability/logger.js"
import { initOtel, shutdownOtel } from "./observability/otel.js"

const env = parseEnv(process.env as Record<string, string | undefined>)
initOtel()
initEvlog()
// The stop also drains the start steps below: a SIGTERM during the recovery
// or the start removals waits for their root helpers (ADR-079, decision 2).
process.once("SIGINT", () => {
  void shutdownResources()
})

process.once("SIGTERM", () => {
  void shutdownResources()
})
// The start steps run under the volume lock, so that no job of another task
// on the data volume runs meanwhile. The first lock runs the recovery: each
// file of a job uid that a crash left goes back to root (ADR-079, decision 2).
await startUnderVolumeLock(async () => {
  // Before the server takes a request: no read or index uses the cache yet.
  await resetCacheForLayout({
    markerPath: CACHE_LAYOUT_MARKER,
    dirs: [REPO_CACHE_DIR, ZOEKT_INDEX_DIR],
  })
  // zoekt-webserver starts with no stale pin. Each task on the volume purges
  // the hot folder only under the lock.
  for (const name of await readdir(ZOEKT_HOT_DIR).catch(() => []))
    await removeTree(join(ZOEKT_HOT_DIR, name))
  // A stopped Zoekt phase leaves its staging directory behind.
  await rm(zoektStagingDirFromIndexDir(ZOEKT_INDEX_DIR), {
    recursive: true,
    force: true,
  })
  // A crash leaves the job folders of its indexer runs behind; the folders of
  // the shared cache layout go too.
  await removeIndexerJobDirs()
  // Close the folders of each repository, and the Zoekt folders, to the jobs of
  // the checkout sandbox (ADR-079, decision 6).
  await closeRepositoryScopes()
  await closeZoektDirs()
  // Each indexer, zoekt-index and ast-grep runs in the checkout sandbox. When
  // its self-test fails, codesearch does not start (ADR-079, decision 8). The
  // self-test runs jobs as the SCIP job uid, and its reaper ends each process
  // of that uid.
  try {
    log.info({
      step: "codesearch.sandbox.self_test_passed",
      message: await runSandboxStartSelfTest(),
    })
  } catch (error) {
    // A SIGTERM came: the stop ends codesearch.
    if (error instanceof SandboxStoppingError) throw error
    log.error({
      step: "codesearch.sandbox.self_test_failed",
      error: error instanceof Error ? error.message : String(error),
    })
    await flushEvlog()
    process.exit(1)
  }
})
// zoekt-webserver starts now (start.sh): the hot folder holds no shard of an
// earlier writer. Off the image, no start.sh waits.
await writeFile(START_DONE_PATH, "").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error
})
// Fails the start on a malformed CODESEARCH_SHARD_STORE or
// CODESEARCH_SHARD_STORE_READ_ONLY.
shardStore()
isShardStoreReadOnly()
const app = createApp(env)

async function shutdownResources() {
  try {
    await stopSandbox()
    await Promise.all([flushEvlog(), shutdownOtel()])
  } finally {
    process.exit(0)
  }
}

export default {
  port: env.PORT,
  fetch: app.fetch,
} satisfies Serve.Options<undefined>
