import { FalkorDB } from "falkordb"

import { closeGraphDb } from "../platform/graph/client.js"

const user = "graph-refused"

/**
 * Runs `fn` while the graph store refuses each graph command: GRAPH_DB_USER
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
  const admin = await FalkorDB.connect({
    url: uri,
    username: process.env.GRAPH_DB_USER || undefined,
    password: process.env.GRAPH_DB_PASSWORD || undefined,
  })
  const store = await admin.connection
  await store.sendCommand(
    `ACL SETUSER ${user} on nopass ~* -@all +@connection +info`.split(" "),
  )
  const previous = {
    user: process.env.GRAPH_DB_USER,
    password: process.env.GRAPH_DB_PASSWORD,
  }
  try {
    await closeGraphDb()
    process.env.GRAPH_DB_USER = user
    process.env.GRAPH_DB_PASSWORD = "unused"
    return await fn()
  } finally {
    await closeGraphDb()
    restore("GRAPH_DB_USER", previous.user)
    restore("GRAPH_DB_PASSWORD", previous.password)
    await store.sendCommand(["ACL", "DELUSER", user])
    await admin.close()
  }
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
