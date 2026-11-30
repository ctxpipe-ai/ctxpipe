import { runTargetChecks } from "ctxpipe/checks"
import { Hono } from "hono"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { useMswServer } from "../../test/msw.js"
import type { AppEnv } from "../app/env.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../test/hono-test-logger.js"

/*
 * The target checks of `ctxpipe/checks` (packages/cli) against the real
 * backend app, with a seeded organization and
 * its personal API key in the test database. MSW gives each request for the
 * target origins to the app, and serves the UI that the app proxies to.
 */

const target = "https://target.test"
// The same app on another origin: AUTH_BASE_URL does not match it.
const otherOrigin = "https://other.test"
let app: { fetch: (request: Request) => Response | Promise<Response> }
let seed: SeededOrg

const server = useMswServer(
  http.all(`${target}/*`, ({ request }) => app.fetch(request)),
  http.all(`${otherOrigin}/*`, ({ request }) => app.fetch(request)),
  http.all("http://ui.test/*", () =>
    HttpResponse.html(
      '<!doctype html><script type="module" crossorigin src="/assets/index-Ab12.js"></script>',
    ),
  ),
)

describe("runTargetChecks (real backend app)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    vi.stubEnv("AUTH_BASE_URL", target)
    vi.stubEnv("UI_PROXY_URL", "http://ui.test")
    seed = await seedOrg()
    const { createApp } = await import("../app/app.js")
    // The test setup turns evlog off, so its middleware makes no request
    // logger. This one gives each request a logger, as in the route tests.
    const outer = new Hono<AppEnv>()
    outer.use(contextStorage())
    outer.use(withTestRequestLogger)
    outer.route("/", createApp())
    app = outer
  })

  afterAll(async () => {
    if (seed) await cleanupSeededOrg(seed)
    vi.unstubAllEnvs()
  })

  it("passes each check on the origin of AUTH_BASE_URL", async () => {
    const results = await runTargetChecks({
      baseUrl: target,
      apiKey: seed.personalApiKey,
    })

    expect(results.filter((result) => result.status !== "pass")).toEqual([])
    expect(results.map((result) => result.id)).toEqual([
      "target.status",
      "target.ui",
      "target.oauth_metadata",
      "target.oauth_server",
      "target.mcp_challenge",
      "target.openapi",
      "target.mcp_read",
    ])
  })

  it("fails the OAuth checks when AUTH_BASE_URL names another origin", async () => {
    const results = await runTargetChecks({ baseUrl: otherOrigin })

    const failed = results.filter((result) => result.status === "fail")
    expect(failed.map((result) => result.id)).toEqual([
      "target.oauth_metadata",
      "target.oauth_server",
      "target.mcp_challenge",
    ])
    expect(failed[0]).toEqual({
      id: "target.oauth_metadata",
      status: "fail",
      detail: `the resource is ${target}/mcp, not ${otherOrigin}/mcp`,
      fix: {
        say: `Set AUTH_BASE_URL of the backend to ${otherOrigin}, then deploy again.`,
      },
    })
  })

  it("fails the MCP read with a key that does not exist", async () => {
    const results = await runTargetChecks({
      baseUrl: target,
      apiKey: "not-a-real-key",
    })

    expect(
      results.find((result) => result.id === "target.mcp_read")?.status,
    ).toBe("fail")
  })

  it("skips the MCP read without an API key", async () => {
    const results = await runTargetChecks({ baseUrl: target })

    expect(results.at(-1)).toEqual({
      id: "target.mcp_read",
      status: "skip",
      detail: "no API key, so no MCP read",
    })
  })

  it("sends no credential to the host of a redirect of /mcp", async () => {
    const redirecting = "https://redirecting.test"
    const secondOrigin = "https://second.test"
    const keysAtSecondOrigin: (string | null)[] = []
    server.use(
      http.all(
        `${redirecting}/mcp`,
        () =>
          new HttpResponse(null, {
            status: 307,
            headers: { location: `${secondOrigin}/mcp` },
          }),
      ),
      http.all(`${redirecting}/*`, ({ request }) => app.fetch(request)),
      http.all(`${secondOrigin}/*`, ({ request }) => {
        keysAtSecondOrigin.push(request.headers.get("x-api-key"))
        return HttpResponse.json({}, { status: 500 })
      }),
    )

    const results = await runTargetChecks({
      baseUrl: redirecting,
      apiKey: seed.personalApiKey,
    })

    expect(
      results.find((result) => result.id === "target.mcp_read"),
    ).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("redirect 307"),
    })
    expect(keysAtSecondOrigin).toEqual([])
  })

  it("refuses a plain HTTP origin that is not loopback before any request", async () => {
    const requests: string[] = []
    server.use(
      http.all("http://target.test/*", ({ request }) => {
        requests.push(request.url)
        return HttpResponse.json({ status: "ok" })
      }),
    )

    await expect(
      runTargetChecks({
        baseUrl: "http://target.test",
        apiKey: seed.personalApiKey,
      }),
    ).rejects.toThrow(
      "Give an https:// origin (http:// only on a loopback host), not http://target.test",
    )
    expect(requests).toEqual([])
  })
})
