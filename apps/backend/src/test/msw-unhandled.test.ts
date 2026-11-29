import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, beforeAll, expect, it } from "vitest"

import { useMswServer } from "../../test/msw.js"

// MSW 3 renamed `onUnhandledRequest` to `onUnhandledFrame`. A wrong option
// name would let a request that no handler answers reach the real network.
// This test proves that `useMswServer` fails such a request instead.

useMswServer()
let hits = 0
const real = createServer((_request, response) => {
  hits += 1
  response.end("real")
})
let url = ""
beforeAll(async () => {
  await new Promise<void>((resolve) => real.listen(0, "127.0.0.1", resolve))
  url = `http://127.0.0.1:${(real.address() as AddressInfo).port}/`
})
afterAll(() => new Promise<void>((resolve) => real.close(() => resolve())))

it("fails a request that no handler answers, and sends nothing to the network", async () => {
  await expect(fetch(url)).rejects.toThrow()
  expect(hits).toBe(0)
})
