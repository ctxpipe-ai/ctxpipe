import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"

import { runSmoke } from "./smoke"

/*
 * A fake ctxpipe origin on a loopback port: a real HTTP server that answers
 * as a deployed stack does. The smoke runs the target checks of
 * `ctxpipe/checks` against it.
 */

const apiKey = "test-api-key"
let statusFailures = 0
let openapiStatus = 200
let mcpKeys: string[] = []
let server: ReturnType<typeof Bun.serve>
let origin = ""

const json = (body: unknown, status = 200) => Response.json(body, { status })

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/.status") {
        if (statusFailures > 0) {
          statusFailures--
          return new Response("starting", { status: 503 })
        }
        return json({ status: "ok" })
      }
      if (pathname === "/")
        return new Response(
          '<!doctype html><script type="module" crossorigin src="/assets/index-Ab12.js"></script>',
          { headers: { "content-type": "text/html" } },
        )
      if (pathname === "/.well-known/oauth-protected-resource/mcp")
        return json({
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/api/auth`],
        })
      if (pathname === "/.well-known/oauth-authorization-server/api/auth")
        return json({
          issuer: `${origin}/api/auth`,
          authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
          token_endpoint: `${origin}/api/auth/oauth2/token`,
          registration_endpoint: `${origin}/api/auth/oauth2/register`,
        })
      if (pathname === "/.docs/openapi")
        return json({ openapi: "3.1.0" }, openapiStatus)
      if (pathname === "/mcp") {
        const key = request.headers.get("x-api-key")
        if (request.method !== "POST")
          return new Response(null, { status: 405 })
        if (!key)
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          })
        mcpKeys.push(key)
        const message = (await request.json()) as {
          id?: number
          method: string
        }
        if (message.id === undefined) return new Response(null, { status: 202 })
        const result = {
          initialize: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          },
          "tools/list": {
            tools: [
              { name: "list_workspaces", inputSchema: { type: "object" } },
            ],
          },
          "tools/call": { content: [{ type: "text", text: "[]" }] },
        }[message.method]
        return json({ jsonrpc: "2.0", id: message.id, result })
      }
      return new Response("not found", { status: 404 })
    },
  })
  origin = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

beforeEach(() => {
  statusFailures = 0
  openapiStatus = 200
  mcpKeys = []
})

const run = (overrides: { apiKey?: string; timeoutMs?: number } = {}) => {
  const lines: string[] = []
  const done = runSmoke({
    baseUrl: origin,
    timeoutMs: 10_000,
    pollMs: 10,
    log: (line) => lines.push(line),
    ...overrides,
  })
  return { done, lines }
}

describe("smoke", () => {
  test("waits for /.status, then passes each check and reads through MCP with the API key", async () => {
    statusFailures = 2
    const { done, lines } = run({ apiKey })

    expect(await done).toBe(true)
    expect(lines.filter((line) => line.startsWith("Waiting"))).toHaveLength(2)
    expect(lines).toContain("PASS target.mcp_read: 1 tools; list_workspaces answered")
    expect(mcpKeys.length).toBeGreaterThan(0)
    expect(new Set(mcpKeys)).toEqual(new Set([apiKey]))
  }, 30_000)

  test("without an API key, it skips the MCP read", async () => {
    const { done, lines } = run()

    expect(await done).toBe(true)
    expect(lines).toContain("SKIP target.mcp_read: no API key, so no MCP read")
    expect(mcpKeys).toEqual([])
  }, 30_000)

  test("fails when a check fails", async () => {
    openapiStatus = 500
    const { done, lines } = run({ apiKey })

    expect(await done).toBe(false)
    expect(lines).toContain("FAIL target.openapi: the spec gave 500")
  }, 30_000)

  test("fails when /.status does not answer in time", async () => {
    statusFailures = 1_000
    const { done } = run({ timeoutMs: 50 })

    await expect(done).rejects.toThrow("/.status did not answer ok")
  })
})
