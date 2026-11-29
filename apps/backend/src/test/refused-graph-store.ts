import { vi } from "vitest"

import { closeGraphDb } from "../platform/graph/client.js"

/** Runs `fn` while the graph store refuses each connection. */
export async function withRefusedGraphStore<T>(
  fn: () => Promise<T>,
): Promise<T> {
  const uri = process.env.GRAPH_DB_URI
  await closeGraphDb()
  vi.stubEnv("GRAPH_DB_URI", "redis://127.0.0.1:1")
  try {
    return await fn()
  } finally {
    await closeGraphDb()
    vi.stubEnv("GRAPH_DB_URI", uri)
  }
}
