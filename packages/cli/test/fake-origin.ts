import { HttpResponse, http } from "msw"

/*
 * A healthy ctxpipe origin in MSW, for the tests of the target checks and of
 * `ctxpipe doctor mcp`. A test changes one answer with `server.use`.
 *
 * The MCP server answers initialize as an event stream with a session, and
 * each later request as JSON, as a Streamable HTTP server can. A request
 * without `apiKey` gets the 401 challenge.
 */
export function fakeOrigin(
  origin: string,
  options: { apiKey: string; record?: (request: Request) => void },
) {
  const authServer = `${origin}/api/auth`
  const record = options.record ?? (() => undefined)
  const mcpHandler = http.post(`${origin}/mcp`, async ({ request }) => {
    record(request)
    if (request.headers.get("x-api-key") !== options.apiKey)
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

  const handlers = [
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
  ]
  return { handlers, mcpHandler }
}
