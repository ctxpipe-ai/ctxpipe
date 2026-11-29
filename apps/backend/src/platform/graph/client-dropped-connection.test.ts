import net from "node:net"

import { initLogger } from "evlog"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { closeGraphDb, withGraphClient } from "./client.js"

// The real falkordb client, against a store that accepts the connection and
// closes it at the first command (for example a proxy without a store behind
// it). falkordb is patched (patches/falkordb@6.6.2.patch): without the patch,
// the error thrown while connecting was unhandled and the connect never settled.

let store: net.Server

beforeEach(async () => {
  initLogger({ silent: true })
  store = net.createServer((socket) =>
    socket.on("data", () => socket.resetAndDestroy()),
  )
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

it("rejects the connect when the store closes the connection", async () => {
  await expect(
    withGraphClient({ orgId: "org_1", orgSlug: "acme" }, async () => "used"),
  ).rejects.toThrow()
})
