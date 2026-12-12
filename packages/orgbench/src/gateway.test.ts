import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

/*
 * The model gateway of an OrgBench run (`runner/model-gateway.yaml`),
 * run with python3 against a node:http stand-in of the model host. The
 * script runs as Compose gives it, with three changes for the host: a free
 * port for port 80, a temporary folder for /out, and plain HTTP to the
 * stand-in.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname
const SONNET = { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }

type Usage = Record<string, number>

/** Starts the gateway with a $1 budget; the stand-in answers with `usages` in turn. */
async function withGateway(
  usages: Usage[],
  body: (send: (bytes: number) => Promise<number>) => Promise<void>,
  env: Record<string, string> = {},
) {
  const answers = [...usages]
  const seen: { key?: unknown; authorization?: string; model: string }[] = []
  // A node:http stand-in, not msw: the client of the model host is a
  // python3 child process, which msw cannot see.
  const upstream = createServer((request, response) => {
    const parts: Buffer[] = []
    request.on("data", (part: Buffer) => parts.push(part))
    request.on("end", () => {
      const { model, provider } = JSON.parse(Buffer.concat(parts).toString())
      const { authorization, "x-api-key": key } = request.headers
      seen.push({ key, authorization, model, ...(provider && { provider }) })
      response.writeHead(200, {
        "content-type": "application/json",
        "x-generation-id": `gen-${answers.length}`,
      })
      response.end(JSON.stringify({ usage: answers.shift() }))
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo
      probe.close(() => resolve(free))
    })
  })
  const out = mkdtempSync(join(tmpdir(), "orgbench-gateway-"))
  const compose = parse(readFileSync(join(BENCH, "model-gateway.yaml"), "utf8"))
  const script: string = compose.configs["model-gateway"].content
  const host = script
    .replaceAll('"/out/', `"${out}/`)
    .replace('(("", 80)', `(("127.0.0.1", ${port})`)
  expect(host).not.toMatch(/"\/out\/|\("", 80\)/)
  const file = join(out, "gateway.py")
  writeFileSync(
    file,
    `import http.client\nhttp.client.HTTPSConnection = http.client.HTTPConnection\n${host}`,
  )
  const { port: upstreamPort } = upstream.address() as AddressInfo
  const gateway = spawn("python3", ["-u", file], {
    env: {
      PATH: process.env.PATH,
      GATEWAY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/api`,
      GATEWAY_KEY: "model-key",
      GATEWAY_AUTH_HEADER: "Authorization",
      GATEWAY_MODEL: "anthropic/claude-sonnet-5-5",
      GATEWAY_PRICES: JSON.stringify(SONNET),
      GATEWAY_BUDGET_USD: "1",
      ...env,
    },
    stdio: "ignore",
  })
  const send = async (bytes: number) => {
    const message = {
      model: "claude-sonnet-5-5",
      max_tokens: 1000,
      messages: [{ role: "user", content: "x".repeat(bytes) }],
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(message),
        })
        await response.arrayBuffer()
        return response.status
      } catch (error) {
        // The gateway is not up yet.
        if (attempt > 100) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }
  try {
    await body(send)
    const spend = JSON.parse(readFileSync(join(out, "spend.json"), "utf8")) as {
      usd: number
      requests: number
      refused: number
    }
    return { ...spend, seen }
  } finally {
    gateway.kill()
    upstream.close()
  }
}

describe("the model gateway of an OrgBench run", () => {
  it("reserves the cached prefix at the cache-read price, and stops the run one answer after its cap", async () => {
    const spend = await withGateway(
      [
        { input_tokens: 10, cache_creation_input_tokens: 200_000 },
        {
          input_tokens: 10,
          cache_read_input_tokens: 200_000,
          cache_creation_input_tokens: 20_000,
        },
        // The model host missed the cache: the answer costs more than its reserve.
        { input_tokens: 10, cache_creation_input_tokens: 230_000 },
      ],
      async (send) => {
        // $0.50 for the first answer.
        expect(await send(200_000)).toBe(200)
        // At the worst cost (220 KB at the cache-write price, $0.56) this
        // request would go over the $1 cap. Its cached prefix of 200,000
        // tokens costs the cache-read price: a reserve of about $0.08.
        expect(await send(220_000)).toBe(200)
        // The uncached rest of this body costs more than the cap allows.
        expect(await send(600_000)).toBe(402)
        // A cache miss takes the spend over the cap by one answer.
        expect(await send(230_000)).toBe(200)
        // After that answer, the gateway refuses each request.
        expect(await send(1_000)).toBe(402)
      },
    )
    expect(spend.requests).toBe(3)
    expect(spend.refused).toBe(2)
    expect(spend.usd).toBeCloseTo(0.5 + (0.02 + 0.05) + 0.575, 3)
    expect(spend.seen[0]).toEqual({
      key: undefined,
      authorization: "Bearer model-key",
      model: "anthropic/claude-sonnet-5-5",
      provider: { order: ["anthropic"], allow_fallbacks: false },
    })
  })

  it("never goes over a strict budget, also when the model host misses the cache", async () => {
    const spend = await withGateway(
      [
        { input_tokens: 10, cache_creation_input_tokens: 200_000 },
        { input_tokens: 10, cache_creation_input_tokens: 190_000 },
      ],
      async (send) => {
        expect(await send(200_000)).toBe(200)
        // At the cache-read price, this request would cost $0.08. A cache
        // miss would cost $0.56, more than the $0.50 that is left.
        expect(await send(220_000)).toBe(402)
        // This one fits, also with a cache miss.
        expect(await send(190_000)).toBe(200)
      },
      { GATEWAY_STRICT: "1" },
    )
    expect(spend.usd).toBeCloseTo(0.975, 3)
    expect(spend.refused).toBe(1)
  })

  it("sends a direct Anthropic key as x-api-key with no provider route, and keeps the cap", async () => {
    const spend = await withGateway(
      [{ input_tokens: 490_000, output_tokens: 10 }],
      async (send) => {
        expect(await send(1_000)).toBe(200)
        expect(await send(20_000)).toBe(402)
      },
      {
        GATEWAY_AUTH_HEADER: "x-api-key",
        GATEWAY_MODEL: "claude-sonnet-5-5",
      },
    )
    expect(spend.seen).toEqual([
      {
        key: "model-key",
        authorization: undefined,
        model: "claude-sonnet-5-5",
      },
    ])
  })
})
