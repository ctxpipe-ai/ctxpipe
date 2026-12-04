import { tryEmitIndexEvent } from "../../observability/indexingLog.js"

/**
 * Runs a long sandbox job (a SCIP indexer or `zoekt-index`) with a
 * `codesearch.index.phase.heartbeat` event every 30 s.
 */
export async function withJobHeartbeat<T>(
  indexerId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const startMs = Date.now()
  const timer = setInterval(() => {
    tryEmitIndexEvent("codesearch.index.phase.heartbeat", {
      indexerId,
      elapsedMs: Date.now() - startMs,
    })
  }, 30_000)
  try {
    return await fn()
  } finally {
    clearInterval(timer)
  }
}
