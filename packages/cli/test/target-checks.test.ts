import { HttpResponse, delay, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { runTargetChecks } from "../src/checks/target.js"

/*
 * A fake ctxpipe origin in MSW. The backend test
 * apps/backend/src/lib/target-checks.integration.test.ts runs the same checks
 * against the real backend app; these tests cover the answers that the real
 * app does not give.
 */

const origin = "https://ctx.example.test"
const authServer = `${origin}/api/auth`
const apiKey = "ctxp_test_key"
let seen: { url: string; headers: Record<string, string> }[] = []

const record = (request: Request) =>
  seen.push({
    url: request.url,
    headers: Object.fromEntries(request.headers.entries()),
  })

// The MCP server answers initialize as an event stream with a session, and
// each later request as JSON, as a Streamable HTTP server can.
const mcpHandler = http.post(`${origin}/mcp`, async ({ request }) => {
  record(request)
  if (request.headers.get("x-api-key") !== apiKey)
    return new HttpResponse(null, {
      status: 401,
      headers: {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      },
    })
  const message = (await request.json()) as { id?: number; method: string }
  if (message.method === "initialize")
    return new HttpResponse(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        },
      })}\n\n`,
      {
        headers: {
          "content-type": "text/event-stream",
          "mcp-session-id": "session-1",
        },
      },
    )
  if (request.headers.get("mcp-session-id") !== "session-1")
    return HttpResponse.json({}, { status: 400 })
  if (message.id === undefined) return new HttpResponse(null, { status: 202 })
  const result = {
    "tools/list": { tools: [{ name: "list_workspaces" }, { name: "query" }] },
    "tools/call": { content: [{ type: "text", text: "[]" }] },
  }[message.method]
  return HttpResponse.json({ jsonrpc: "2.0", id: message.id, result })
})

const server = setupServer(
  http.get(`${origin}/.status`, ({ request }) => {
    record(request)
    return HttpResponse.json({ status: "ok" })
  }),
  http.get(`${origin}/`, () =>
    HttpResponse.html(
      '<!doctype html><script type="module" crossorigin src="/assets/index-Ab12.js"></script>',
    ),
  ),
  http.get(`${origin}/.well-known/oauth-protected-resource/mcp`, () =>
    HttpResponse.json({
      resource: `${origin}/mcp`,
      authorization_servers: [authServer],
    }),
  ),
  http.get(`${origin}/.well-known/oauth-authorization-server/api/auth`, () =>
    HttpResponse.json({
      issuer: authServer,
      authorization_endpoint: `${authServer}/oauth2/authorize`,
      token_endpoint: `${authServer}/oauth2/token`,
      registration_endpoint: `${authServer}/oauth2/register`,
    }),
  ),
  http.get(`${origin}/.docs/openapi`, () =>
    HttpResponse.json({ openapi: "3.1.0" }),
  ),
  mcpHandler,
)

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => {
  server.resetHandlers()
  seen = []
})
afterAll(() => server.close())

const byId = (results: Awaited<ReturnType<typeof runTargetChecks>>) =>
  Object.fromEntries(results.map((result) => [result.id, result]))

describe("runTargetChecks", () => {
  it("passes each check and reads through MCP with the API key", async () => {
    const results = await runTargetChecks({ baseUrl: origin, apiKey })

    expect(results).toEqual([
      { id: "target.status", status: "pass", detail: "ok" },
      {
        id: "target.ui",
        status: "pass",
        detail: "serves /assets/index-Ab12.js",
      },
      {
        id: "target.oauth_metadata",
        status: "pass",
        detail: `resource ${origin}/mcp`,
      },
      {
        id: "target.oauth_server",
        status: "pass",
        detail: `issuer ${authServer}`,
      },
      {
        id: "target.mcp_challenge",
        status: "pass",
        detail: "401 with the resource metadata of this origin",
      },
      { id: "target.openapi", status: "pass", detail: "OpenAPI 3.1.0" },
      {
        id: "target.mcp_read",
        status: "pass",
        detail: "2 tools; list_workspaces answered",
      },
    ])
  })

  it("skips the MCP read without an API key, and names no key in a result", async () => {
    const results = await runTargetChecks({ baseUrl: origin, apiKey: "  " })

    expect(byId(results)["target.mcp_read"]).toEqual({
      id: "target.mcp_read",
      status: "skip",
      detail: "no API key, so no MCP read",
    })
    expect(
      JSON.stringify(await runTargetChecks({ baseUrl: origin, apiKey })),
    ).not.toContain(apiKey)
  })

  it("fails the OAuth checks with a fix when the backend names another origin", async () => {
    server.use(
      http.get(`${origin}/.well-known/oauth-protected-resource/mcp`, () =>
        HttpResponse.json({
          resource: "https://other.example.test/mcp",
          authorization_servers: [authServer],
        }),
      ),
    )

    const results = byId(await runTargetChecks({ baseUrl: origin }))

    expect(results["target.oauth_metadata"]).toEqual({
      id: "target.oauth_metadata",
      status: "fail",
      detail: `the resource is https://other.example.test/mcp, not ${origin}/mcp`,
      fix: {
        say: `Set AUTH_BASE_URL of the backend to ${origin}, then deploy again.`,
      },
    })
    expect(results["target.oauth_server"]?.status).toBe("fail")
    expect(results["target.status"]?.status).toBe("pass")
  })

  it("fails authorization-server metadata without a registration endpoint", async () => {
    server.use(
      http.get(
        `${origin}/.well-known/oauth-authorization-server/api/auth`,
        () =>
          HttpResponse.json({
            issuer: authServer,
            authorization_endpoint: `${authServer}/oauth2/authorize`,
            token_endpoint: `${authServer}/oauth2/token`,
          }),
      ),
    )

    const results = byId(await runTargetChecks({ baseUrl: origin }))

    expect(results["target.oauth_server"]).toMatchObject({
      status: "fail",
      detail:
        "the authorization server metadata has no https:// registration_endpoint",
    })
  })

  it("fails the MCP read when a tool call gives an error", async () => {
    server.use(
      http.post(`${origin}/mcp`, async ({ request }) => {
        const message = (await request.clone().json()) as {
          id?: number
          method: string
        }
        if (message.method !== "tools/call") return undefined
        return HttpResponse.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { isError: true, content: [] },
        })
      }),
      mcpHandler,
    )

    const results = byId(await runTargetChecks({ baseUrl: origin, apiKey }))

    expect(results["target.mcp_read"]).toEqual({
      id: "target.mcp_read",
      status: "fail",
      detail: "list_workspaces gave an error",
    })
  })

  it.each([
    ["tools/call", {}, "list_workspaces gave no content array"],
    ["tools/call", null, "tools/call gave no result object"],
    [
      "tools/list",
      { tools: "list_workspaces" },
      "tools/list gave no tools array",
    ],
    [
      "tools/call",
      { content: [null] },
      "list_workspaces gave a content block that is not an MCP content block",
    ],
    [
      "tools/call",
      { content: [{ type: "text" }] },
      "list_workspaces gave a content block that is not an MCP content block",
    ],
    [
      "initialize",
      { protocolVersion: "2025-06-18" },
      "initialize gave no capabilities object",
    ],
    [
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {} },
      "initialize gave no serverInfo with a name and a version",
    ],
    ["initialize", { capabilities: {} }, "initialize gave no protocolVersion"],
  ])(
    "fails the MCP read when %s gives a malformed result",
    async (method, result, detail) => {
      server.use(
        http.post(`${origin}/mcp`, async ({ request }) => {
          const message = (await request.clone().json()) as {
            id?: number
            method: string
          }
          if (message.method !== method || !request.headers.get("x-api-key"))
            return undefined
          return HttpResponse.json(
            { jsonrpc: "2.0", id: message.id, result },
            { headers: { "mcp-session-id": "session-1" } },
          )
        }),
        mcpHandler,
      )

      const results = byId(await runTargetChecks({ baseUrl: origin, apiKey }))

      expect(results["target.mcp_read"]).toEqual({
        id: "target.mcp_read",
        status: "fail",
        detail,
      })
    },
  )

  it("sends the headers of the options only to the origin, and follows no redirect", async () => {
    const other = "https://auth.other.test"
    const redirected: string[] = []
    server.use(
      http.get(`${origin}/.well-known/oauth-protected-resource/mcp`, () =>
        HttpResponse.json({
          resource: `${origin}/mcp`,
          authorization_servers: [other],
        }),
      ),
      http.get(
        `${other}/.well-known/oauth-authorization-server`,
        ({ request }) => {
          record(request)
          return HttpResponse.json({ issuer: other })
        },
      ),
      http.get(`${origin}/.docs/openapi`, () =>
        HttpResponse.redirect(`${other}/openapi`, 307),
      ),
      http.get(`${other}/openapi`, ({ request }) => {
        redirected.push(request.url)
        return HttpResponse.json({ openapi: "3.1.0" })
      }),
    )

    const results = byId(
      await runTargetChecks({
        baseUrl: origin,
        headers: { "cf-access-client-secret": "access-secret" },
      }),
    )

    const toOther = seen.filter((request) => request.url.startsWith(other))
    expect(toOther).toHaveLength(1)
    expect(toOther[0]?.headers["cf-access-client-secret"]).toBeUndefined()
    expect(
      seen.find((request) => request.url === `${origin}/.status`)?.headers[
        "cf-access-client-secret"
      ],
    ).toBe("access-secret")
    expect(results["target.openapi"]).toMatchObject({
      status: "fail",
      detail:
        "GET /.docs/openapi gave the redirect 307. The checks follow no redirect.",
    })
    expect(redirected).toEqual([])
  })

  it("fails a check that times out, and runs the next one", async () => {
    server.use(
      http.get(`${origin}/`, async () => {
        await delay("infinite")
        return HttpResponse.html("")
      }),
    )

    const results = byId(
      await runTargetChecks({ baseUrl: origin, timeoutMs: 50 }),
    )

    expect(results["target.ui"]).toEqual({
      id: "target.ui",
      status: "fail",
      detail: "the request timed out",
    })
    expect(results["target.openapi"]?.status).toBe("pass")
  })

  it("refuses a plain HTTP origin that is not loopback before any request", async () => {
    await expect(
      runTargetChecks({ baseUrl: "http://ctx.example.test", apiKey }),
    ).rejects.toThrow(
      "Give an https:// origin (http:// only on a loopback host), not http://ctx.example.test",
    )
    expect(seen).toEqual([])
  })
})
