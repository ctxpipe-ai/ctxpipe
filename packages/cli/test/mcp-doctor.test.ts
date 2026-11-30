import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { runMcpDoctor } from "../src/commands.js"

/*
 * `ctxpipe doctor mcp` runs the target checks of `ctxpipe/checks`
 * (test/target-checks.test.ts covers each check). These tests cover what the
 * doctor adds: the URL rule, the overall status, the output and the exit
 * code. MSW serves a healthy ctxpipe origin.
 */

const origin = "https://app.example.test"
const secret = "ctxp_must_not_be_printed"
let mcpKeys: (string | null)[] = []

const server = setupServer(
  http.get(`${origin}/.status`, () => HttpResponse.json({ status: "ok" })),
  http.get(`${origin}/`, () =>
    HttpResponse.html(
      '<script type="module" crossorigin src="/assets/index-Ab12.js"></script>',
    ),
  ),
  http.get(`${origin}/.well-known/oauth-protected-resource/mcp`, () =>
    HttpResponse.json({
      resource: `${origin}/mcp`,
      authorization_servers: [`${origin}/api/auth`],
    }),
  ),
  http.get(`${origin}/.well-known/oauth-authorization-server/api/auth`, () =>
    HttpResponse.json({
      issuer: `${origin}/api/auth`,
      authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
      token_endpoint: `${origin}/api/auth/oauth2/token`,
      registration_endpoint: `${origin}/api/auth/oauth2/register`,
    }),
  ),
  http.get(`${origin}/.docs/openapi`, () =>
    HttpResponse.json({ openapi: "3.1.0" }),
  ),
  http.post(`${origin}/mcp`, async ({ request }) => {
    const key = request.headers.get("x-api-key")
    mcpKeys.push(key)
    if (!key)
      return new HttpResponse(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      })
    const message = (await request.json()) as { id?: number; method: string }
    if (message.id === undefined) return new HttpResponse(null, { status: 202 })
    const result = {
      initialize: { protocolVersion: "2025-06-18", capabilities: {} },
      "tools/list": { tools: [{ name: "list_workspaces" }] },
      "tools/call": { content: [] },
    }[message.method]
    return HttpResponse.json({ jsonrpc: "2.0", id: message.id, result })
  }),
)

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
beforeEach(() => {
  vi.stubEnv("CTXPIPE_API_KEY", "")
  mcpKeys = []
})
afterEach(() => {
  server.resetHandlers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.exitCode = undefined
})
afterAll(() => server.close())

const run = async (url: string, json: boolean) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
  await runMcpDoctor({ url, timeoutMs: 1_000, json })
  return String(log.mock.calls[0]?.[0])
}

describe("ctxpipe doctor mcp", () => {
  it("is ready for OAuth on a healthy origin without an API key", async () => {
    const result = JSON.parse(await run(`${origin}/mcp`, true)) as {
      status: string
      target: string
      checks: { id: string; status: string }[]
    }

    expect(result.status).toBe("ready-for-oauth")
    expect(result.target).toBe(`${origin}/mcp`)
    expect(result.checks.map(({ id, status }) => `${id} ${status}`)).toEqual([
      "target.status pass",
      "target.ui pass",
      "target.oauth_metadata pass",
      "target.oauth_server pass",
      "target.mcp_challenge pass",
      "target.openapi pass",
      "target.mcp_read skip",
    ])
    expect(process.exitCode).toBeUndefined()
  })

  it("reads through MCP with CTXPIPE_API_KEY and never prints the key", async () => {
    vi.stubEnv("CTXPIPE_API_KEY", secret)

    const output = await run(`${origin}/mcp`, true)

    expect(JSON.parse(output)).toMatchObject({ status: "ready-for-api-key" })
    expect(output).not.toContain(secret)
    expect(mcpKeys).toContain(secret)
    expect(process.exitCode).toBeUndefined()
  })

  it("fails with exit code 1 and prints each check with its fix", async () => {
    server.use(
      http.get(`${origin}/.well-known/oauth-protected-resource/mcp`, () =>
        HttpResponse.json({ resource: "https://old.example.test/mcp" }),
      ),
    )

    const output = await run(`${origin}/mcp`, false)

    expect(output).toContain(
      `FAIL target.oauth_metadata: the resource is https://old.example.test/mcp, not ${origin}/mcp`,
    )
    expect(output).toContain(
      `Fix: Set AUTH_BASE_URL of the backend to ${origin}, then deploy again.`,
    )
    expect(output).toContain("Result: failed")
    expect(process.exitCode).toBe(1)
  })

  it("shows only the origin and /mcp, not the query of --url", async () => {
    const output = await run(`${origin}/mcp?access_token=secret-value`, false)

    expect(output).toContain(`Target: ${origin}/mcp\n`)
    expect(output).not.toContain("secret-value")
  })

  it("refuses a URL that is not the MCP path, or remote HTTP, before any request", async () => {
    await expect(run(`${origin}/api`, true)).rejects.toThrow(
      '--url must be the ctxpipe MCP URL, with the path "/mcp"',
    )
    await expect(run("http://app.example.test/mcp", true)).rejects.toThrow(
      "Give an https:// origin",
    )
    await expect(run("not a url", true)).rejects.toThrow(
      "--url is not a valid URL",
    )
    expect(mcpKeys).toEqual([])
  })
})
