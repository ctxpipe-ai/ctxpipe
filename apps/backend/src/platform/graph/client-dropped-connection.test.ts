import net from "node:net"

import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { closeGraphDb, withGraphClient } from "./client.js"

// The real falkordb client, against a store that accepts the connection and
// closes it at the first command (for example a proxy without a store behind
// it). falkordb is patched (patches/falkordb@6.6.2.patch): without the patch,
// the error thrown while connecting was unhandled and the connect never settled.

let store: net.Server
let connections = 0

beforeEach(async () => {
  connections = 0
  store = net.createServer((socket) => {
    connections += 1
    socket.on("data", () => socket.resetAndDestroy())
  })
  await new Promise<void>((resolve) => store.listen(0, "127.0.0.1", resolve))
  const { port } = store.address() as net.AddressInfo
  vi.stubEnv("GRAPH_DB_PROVIDER", "falkordb")
  vi.stubEnv("GRAPH_DB_URI", `redis://127.0.0.1:${port}`)
})

afterEach(async () => {
  await closeGraphDb()
  vi.unstubAllEnvs()
  await new Promise((resolve) => store.close(resolve))
})

it("rejects the connect when the store closes the connection, and connects again on the next call", async () => {
  const scope = { orgId: "org_1", orgSlug: "acme" }
  const use = async () => "used"
  // The reset arrives as a read error or as the close, depending on timing.
  const closed = /ECONNRESET|Socket closed unexpectedly/
  await expect(withGraphClient(scope, use)).rejects.toThrow(closed)
  await expect(withGraphClient(scope, use)).rejects.toThrow(closed)
  expect(connections).toBe(2)
})
