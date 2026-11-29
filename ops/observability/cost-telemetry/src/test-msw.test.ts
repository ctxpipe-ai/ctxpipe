import { afterAll, beforeAll, expect, it } from "bun:test"

import { setupFetchMocks } from "./test-msw"

// Under Bun the `setupServer` of `msw/node` intercepts nothing, so a request
// would reach the real network. This test proves that `setupFetchMocks`
// fails a request that no handler answers instead.

const network = setupFetchMocks()
let hits = 0
const real = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => {
    hits += 1
    return new Response("real")
  },
})
beforeAll(() => network.enable())
afterAll(async () => {
  await network.disable()
  await real.stop()
})

it("fails a request that no handler answers, and sends nothing to the network", async () => {
  await expect(fetch(`http://127.0.0.1:${real.port}/`)).rejects.toThrow()
  expect(hits).toBe(0)
})
