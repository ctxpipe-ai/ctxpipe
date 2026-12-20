import { createHash } from "node:crypto"

import { http, HttpResponse, passthrough } from "msw"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"

import { runCli } from "../src/cli.js"

// Keep test credentials out of the host keychain.
vi.mock("@napi-rs/keyring", () => {
  const store = new Map<string, string>()
  return {
    AsyncEntry: class {
      private readonly key: string
      constructor(service: string, account: string) {
        this.key = `${service}:${account}`
      }
      async getPassword() {
        return store.get(this.key) ?? null
      }
      async setPassword(value: string) {
        store.set(this.key, value)
      }
      async deletePassword() {
        return store.delete(this.key)
      }
    },
  }
})

const origin = "https://login.test"
const endpoint = `${origin}/.auth/api/v1/auth/oauth2`
const server = setupServer(
  http.get("http://127.0.0.1:*/callback", () => passthrough()),
)
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.exitCode = undefined
})
afterAll(() => server.close())

it("uses a separate grant for each origin, saves a refresh and prefers an explicit API key", async () => {
  vi.stubEnv("CTXPIPE_API_KEY", undefined)
  let redirect = ""
  const grants: URLSearchParams[] = []
  const calls: (string | null)[][] = []
  server.use(
    http.post(`${endpoint}/register`, async ({ request }) => {
      const body = (await request.json()) as { redirect_uris: string[] }
      redirect = body.redirect_uris[0] ?? ""
      return HttpResponse.json({ client_id: "public" }, { status: 201 })
    }),
    http.post(`${endpoint}/token`, async ({ request }) => {
      grants.push(new URLSearchParams(await request.text()))
      return HttpResponse.json({
        access_token: `access${grants.length}`,
        refresh_token: `refresh${grants.length}`,
        expires_in: grants.length === 1 ? 1 : 3600,
      })
    }),
    http.post(`${origin}/mcp`, ({ request }) => {
      calls.push([
        request.headers.get("authorization"),
        request.headers.get("x-api-key"),
      ])
      return HttpResponse.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "echo access2" }],
        },
      })
    }),
  )
  const out = vi.spyOn(console, "log").mockImplementation(() => undefined)
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined)
  const login = runCli(["auth", "login", "--mcp", "--base-url", origin])
  await vi.waitFor(() => expect(err).toHaveBeenCalled())
  const url = new URL(String(err.mock.calls[0]?.[0]).split("\n").at(-1) ?? "")
  const query = url.searchParams
  expect(`${url.origin}${url.pathname}`).toBe(`${endpoint}/authorize`)
  expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  expect(query.get("redirect_uri")).toBe(redirect)
  expect(query.get("scope")).toBe("ctxpipe:read offline_access")
  expect(query.get("resource")).toBe(`${origin}/mcp`)
  expect(query.get("code_challenge_method")).toBe("S256")
  expect((await fetch(`${redirect}?code=other&state=wrong`)).status).toBe(400)
  await fetch(`${redirect}?code=approved&state=${query.get("state")}`)
  await login
  expect(grants[0]?.get("code")).toBe("approved")
  expect(grants[0]?.get("client_id")).toBe("public")
  expect(
    createHash("sha256")
      .update(grants[0]?.get("code_verifier") ?? "")
      .digest("base64url"),
  ).toBe(query.get("code_challenge"))
  const run = (base = origin) =>
    runCli(["workspaces", "--base-url", base, "--json"])
  await run("https://other.test")
  expect(err).toHaveBeenLastCalledWith(
    expect.stringContaining("auth login --mcp"),
  )
  expect(grants).toHaveLength(1)
  await run()
  await run()
  expect(grants).toHaveLength(2)
  expect(grants[1]?.get("grant_type")).toBe("refresh_token")
  expect(grants[1]?.get("refresh_token")).toBe("refresh1")
  expect(grants[1]?.get("resource")).toBe(`${origin}/mcp`)
  expect(JSON.stringify([err.mock.calls, out.mock.calls])).not.toContain(
    "access2",
  )
  vi.stubEnv("CTXPIPE_API_KEY", "test-key")
  await run()
  expect(calls).toEqual([
    ["Bearer access2", null],
    ["Bearer access2", null],
    [null, "test-key"],
  ])
  vi.stubEnv("CTXPIPE_API_KEY", undefined)
  await runCli(["auth", "logout", "--mcp", "--base-url", origin])
  await run()
  expect(err).toHaveBeenLastCalledWith(
    expect.stringContaining("auth login --mcp"),
  )
  expect(calls).toHaveLength(3)
})
