import { OpenAPIHono } from "@hono/zod-openapi"
import { HttpResponse, http } from "msw"
import { describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import { forwardToUpstream } from "./openai-upstream.js"

const origin = "http://provider.test"
const server = useMswServer()
function app(statuses: number[], seen: string[] = []) {
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use(withTestRequestLogger)
  app.use("*", async (c, next) => {
    c.set(
      "env",
      parseEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://localhost/fixture",
        AUTH_SECRET: "abcdefghijklmnopqrstuvwxyz123456",
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_API_KEY: "fixture-key",
      }),
    )
    await next()
  })
  app.post("/", (c) =>
    forwardToUpstream(
      c,
      "/v1/chat/completions",
      {},
      {
        origin,
        observe: (chunk) => {
          seen.push(new TextDecoder().decode(chunk))
        },
        onObservedComplete: (status) => {
          statuses.push(status)
        },
      },
    ),
  )
  return app
}

describe("model proxy completion", () => {
  it.each([200, 429, 502])(
    "records the upstream status %s once",
    async (status) => {
      server.use(
        http.post(`${origin}/v1/chat/completions`, () =>
          HttpResponse.json({}, { status }),
        ),
      )
      const statuses: number[] = []
      const response = await app(statuses).request("/", { method: "POST" })
      await response.text()
      expect(statuses).toEqual([status])
    },
  )
  it("records an unreachable provider", async () => {
    server.use(
      http.post(`${origin}/v1/chat/completions`, () => HttpResponse.error()),
    )
    const statuses: number[] = []
    const response = await app(statuses).request("/", { method: "POST" })
    expect(response.status).toBe(502)
    expect(statuses).toEqual([502])
  })
  it("records a stream failure", async () => {
    server.use(
      http.post(
        `${origin}/v1/chat/completions`,
        () =>
          new HttpResponse(
            // The upstream disconnects after its first chunk, inside a
            // chunked body (as a streamed completion is): the body fails.
            // A body that ends at the close of the connection would just end.
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {}\n\n"))
              },
              async pull(controller) {
                await new Promise((resolve) => setTimeout(resolve, 10))
                controller.error(new Error("fixture disconnect"))
              },
            }),
            { headers: { "transfer-encoding": "chunked" } },
          ),
      ),
    )
    const statuses: number[] = []
    const response = await app(statuses).request("/", { method: "POST" })
    await expect(response.text()).rejects.toThrow()
    expect(statuses).toEqual([502])
  })
  it("reads the usage of a call that the client cancels", async () => {
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const bytes = (text: string) => new TextEncoder().encode(text)
    server.use(
      http.post(
        `${origin}/v1/chat/completions`,
        () =>
          new HttpResponse(
            new ReadableStream<Uint8Array>({
              start(controller) {
                upstream = controller
                controller.enqueue(bytes("data: first\n\n"))
              },
            }),
          ),
      ),
    )
    const statuses: number[] = []
    const seen: string[] = []
    const response = await app(statuses, seen).request("/", { method: "POST" })
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    expect(statuses).toEqual([])
    upstream?.enqueue(bytes("data: usage\n\n"))
    upstream?.close()
    await vi.waitFor(() => expect(statuses).toEqual([499]))
    expect(seen.join("")).toBe("data: first\n\ndata: usage\n\n")
  })
  it("stops a cancelled call that does not end in time", async () => {
    let stopped = false
    server.use(
      http.post(
        `${origin}/v1/chat/completions`,
        () =>
          new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: first\n\n"))
              },
              cancel() {
                stopped = true
              },
            }),
          ),
      ),
    )
    const statuses: number[] = []
    const response = await app(statuses).request("/", { method: "POST" })
    const reader = response.body?.getReader()
    await reader?.read()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await reader?.cancel()
      await vi.advanceTimersByTimeAsync(59_000)
      expect(stopped).toBe(false)
      await vi.advanceTimersByTimeAsync(1_000)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(stopped).toBe(true))
    expect(statuses).toEqual([499])
  })
})

// CTX-2079: no model setting points at a provider by default.
describe("model proxy with no MODEL_PROVIDER", () => {
  it("forwards nothing, also with a URL and a key, and names the cause", async () => {
    let calls = 0
    server.use(
      http.post("http://gateway.test/v1/chat/completions", () => {
        calls += 1
        return HttpResponse.json({})
      }),
    )
    const app = new OpenAPIHono<AppEnv>()
    app.use(contextStorage())
    app.use(withTestRequestLogger)
    app.use("*", async (c, next) => {
      c.set(
        "env",
        parseEnv({
          NODE_ENV: "test",
          DATABASE_URL: "postgres://localhost/fixture",
          AUTH_SECRET: "abcdefghijklmnopqrstuvwxyz123456",
          MODEL_PROVIDER_URL: "http://gateway.test/v1",
          MODEL_PROVIDER_API_KEY: "fixture-key",
        }),
      )
      await next()
    })
    app.post("/", (c) => forwardToUpstream(c, "/v1/chat/completions", {}))
    const res = await app.request("/", { method: "POST" })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ reason: "no-upstream-url" })
    expect(calls).toBe(0)
  })
})
