import { createHash } from "node:crypto"

import { http, HttpResponse, passthrough } from "msw"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, expect, it } from "vitest"

import { authorize, refresh } from "../src/mcp/login.js"

const origin = "https://login.test"
const endpoint = origin + "/.auth/api/v1/auth/oauth2"
const server = setupServer(
  http.get("http://127.0.0.1:*/callback", () => passthrough()),
)
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

it("binds read consent to the loopback callback and refreshes only at the selected origin", async () => {
  let redirect = ""
  let challenge = ""
  const grants: URLSearchParams[] = []
  server.use(
    http.post(endpoint + "/register", async ({ request }) => {
      const body = (await request.json()) as { redirect_uris: string[] }
      redirect = body.redirect_uris[0]!
      return HttpResponse.json({ client_id: "public" }, { status: 201 })
    }),
    http.post(endpoint + "/token", async ({ request }) => {
      grants.push(new URLSearchParams(await request.text()))
      return HttpResponse.json({
        access_token: "access" + grants.length,
        refresh_token: "refresh" + grants.length,
        expires_in: 3600,
      })
    }),
  )
  const consent = await authorize(origin, async (url) => {
    const query = url.searchParams
    expect(url.origin + url.pathname).toBe(endpoint + "/authorize")
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(query.get("redirect_uri")).toBe(redirect)
    expect(query.get("scope")).toBe("ctxpipe:read offline_access")
    expect(query.get("resource")).toBe(origin + "/mcp")
    expect(query.get("code_challenge_method")).toBe("S256")
    challenge = query.get("code_challenge")!
    expect((await fetch(redirect + "?code=other&state=wrong")).status).toBe(400)
    await fetch(redirect + "?code=approved&state=" + query.get("state"))
  })
  expect(consent.accessToken).toBe("access1")
  expect(grants[0]?.get("code")).toBe("approved")
  expect(grants[0]?.get("client_id")).toBe("public")
  expect(
    createHash("sha256")
      .update(grants[0]!.get("code_verifier")!)
      .digest("base64url"),
  ).toBe(challenge)
  const renewed = await refresh(origin, consent)
  expect(grants[1]?.get("grant_type")).toBe("refresh_token")
  expect(grants[1]?.get("refresh_token")).toBe("refresh1")
  expect(grants[1]?.get("resource")).toBe(origin + "/mcp")
  expect(renewed.refreshToken).toBe("refresh2")
})
