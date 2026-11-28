import { FalkorDB } from "falkordb"

import { closeGraphDb } from "../platform/graph/client.js"

const user = "graph-refused"

/**
 * Runs `fn` while the graph store refuses each graph command: GRAPH_DB_URI
 * names a user of the store that may only open the connection, so each graph
 * read and write fails with NOPERM.
 *
 * A refused port cannot stand in. Under MSW 3, a client that waits for
 * "connect" gets it also for a port that refuses the connection, and the
 * graph client then never settles.
 */
export async function withRefusedGraphStore<T>(
  fn: () => Promise<T>,
): Promise<T> {
  const uri = process.env.GRAPH_DB_URI
  if (!uri) throw new Error("GRAPH_DB_URI is required for a refused graph")
  const admin = await FalkorDB.connect({ url: uri })
  const store = await admin.connection
  await store.sendCommand(
    `ACL SETUSER ${user} on nopass ~* -@all +@connection +info`.split(" "),
  )
  const refused = new URL(uri)
  refused.username = user
  refused.password = "unused"
  await closeGraphDb()
  process.env.GRAPH_DB_URI = refused.href
  try {
    return await fn()
  } finally {
    await closeGraphDb()
    process.env.GRAPH_DB_URI = uri
    await store.sendCommand(["ACL", "DELUSER", user])
    await admin.close()
  }
}
