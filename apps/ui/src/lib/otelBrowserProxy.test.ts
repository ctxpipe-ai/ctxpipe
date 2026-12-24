import { delay, HttpResponse, http } from "msw"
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

import { Route } from "@/routes/[.]otel.v1.$signal"

type Captured = {
  url: string
  authorization: string | null
  contentType: string | null
  token: string | null
  body: unknown
}

let captured: Captured | null = null
let upstreamPosts = 0

const server = setupServer(
  http.post("http://127.0.0.1:4318/*", async ({ request }) => {
    upstreamPosts += 1
    captured = {
      url: request.url,
      authorization: request.headers.get("authorization"),
      contentType: request.headers.get("content-type"),
      token: request.headers.get("x-token"),
      body: await request.json(),
    }
    return HttpResponse.json({ partialSuccess: {} })
  }),
)

const serverHandlers = (
  Route.options as unknown as {
    server: {
      handlers: Record<
        string,
        (ctx: {
          request: Request
          params: { signal: string }
        }) => Promise<Response>
      >
    }
  }
).server.handlers

const post = serverHandlers.POST
if (!post) throw new Error("POST handler missing")

/** Node and Bun omit Content-Length on `new Request`; browsers send it. */
function setKnownContentLength(
  headers: Headers,
  body: BodyInit | null | undefined,
): void {
  if (headers.has("content-length") || body == null) return
  const bytes =
    typeof body === "string"
      ? new TextEncoder().encode(body).byteLength
      : body instanceof Uint8Array
        ? body.byteLength
        : body instanceof ArrayBuffer
          ? body.byteLength
          : null
  if (bytes != null) headers.set("content-length", String(bytes))
}

function sameOriginRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  if (!headers.has("origin")) headers.set("origin", new URL(url).origin)
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  setKnownContentLength(headers, init.body)
  return new Request(url, { method: "POST", ...init, headers })
}

/** Browser hit the public backend; the UI process sees its private host. */
function proxiedUiRequest(init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  headers.set("x-forwarded-host", "backend-pr-343.up.railway.app")
  headers.set("x-forwarded-proto", "https")
  if (!headers.has("origin")) {
    headers.set("origin", "https://backend-pr-343.up.railway.app")
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  setKnownContentLength(headers, init.body)
  return new Request("http://ui.railway.internal:3002/.otel/v1/traces", {
    method: "POST",
    ...init,
    headers,
  })
}

async function postSignal(signal: string, request: Request): Promise<Response> {
  const response = await post({ request, params: { signal } })
  return response
}

describe("POST /.otel/v1/$signal", () => {
  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" })
  })

  beforeEach(() => {
    // MSW mocks the collector, but fetch still checks the URL first: it
    // refuses a blocked port such as 9, so the tests use the OTLP port.
    vi.stubEnv(
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "http://127.0.0.1:4318/v1/traces",
    )
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "")
    vi.stubEnv(
      "OTEL_EXPORTER_OTLP_HEADERS",
      "authorization=Basic%20abc=,x-token=a=b",
    )
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "pr-343")
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "")
    vi.stubEnv("AUTH_BASE_URL", "https://app.example")
    vi.stubEnv("AUTH_ALLOWED_ORIGINS", "https://backend-pr-343.up.railway.app")
    captured = null
    upstreamPosts = 0
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    server.resetHandlers()
  })

  afterAll(() => {
    server.close()
  })

  it("registers only POST", () => {
    expect(Object.keys(serverHandlers)).toEqual(["POST"])
  })

  it("returns 204 when that signal's exporter endpoint is unset", async () => {
    const logs = await postSignal(
      "logs",
      sameOriginRequest("https://app.example/.otel/v1/logs", { body: "{}" }),
    )
    expect(logs.status).toBe(204)

    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
    const traces = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", { body: "{}" }),
    )
    expect(traces.status).toBe(204)
    expect(upstreamPosts).toBe(0)
  })

  it("forwards a scrubbed body with the resource pinned to service.name=ui", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        headers: { Authorization: "browser-should-not-forward" },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  {
                    key: "service.name",
                    value: { stringValue: "backend" },
                  },
                  {
                    key: "enduser.id",
                    value: { stringValue: "user_forged" },
                  },
                  {
                    key: "rum.sessionId",
                    value: { stringValue: "5abd8152fd3ba7e4f4436f9750f5442d" },
                  },
                ],
              },
              scopeSpans: [
                {
                  scope: { name: "llm-sdk" },
                  spans: [
                    {
                      name: "GET /.auth/reset-password/sekret?next=1 /invite/v1.payload.sig",
                      attributes: [
                        {
                          key: "gen_ai.request.model",
                          value: { stringValue: "gpt-test" },
                        },
                        {
                          key: "location.href",
                          value: {
                            stringValue:
                              "https://user:pass@app.example/.auth/accept-invitation?invitationId=inv_not_real#done",
                          },
                        },
                        {
                          key: "user.email",
                          value: { stringValue: "alice@example.com" },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              resource: {
                attributes: [
                  {
                    key: "rum.sessionId",
                    value: { stringValue: "alice@example.com" },
                  },
                ],
              },
              scopeSpans: [],
            },
          ],
          resourceLogs: [
            {
              scopeLogs: [
                {
                  logRecords: [
                    {
                      body: {
                        stringValue:
                          "see /.auth/api/v1/public/invitations/inv_not_real?x=1 bob@example.com",
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(upstreamPosts).toBe(1)
    expect(captured?.url).toBe("http://127.0.0.1:4318/v1/traces")
    expect(captured?.authorization).toBe("Basic abc=")
    expect(captured?.token).toBe("a=b")
    expect(captured?.contentType).toBe("application/json")
    const body = captured?.body as {
      resourceSpans: Array<{
        resource: {
          attributes: Array<{ key: string; value: { stringValue: string } }>
        }
        scopeSpans: Array<{
          scope?: { name: string }
          spans: Array<{
            name: string
            attributes: Array<{ key: string; value: { stringValue: string } }>
          }>
        }>
      }>
      resourceLogs: Array<{
        resource: { attributes: Array<{ key: string }> }
        scopeLogs: Array<{
          logRecords: Array<{ body: { stringValue: string } }>
        }>
      }>
    }
    const span = body.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(body.resourceSpans[0]?.scopeSpans[0]?.scope?.name).toBe("llm-sdk")
    expect(span?.name).toBe("GET /.auth/reset-password/{token} /invite/{token}")
    expect(span?.attributes.map((attribute) => attribute.key)).toEqual([
      "gen_ai.request.model",
      "location.href",
      "user.email",
    ])
    expect(span?.attributes[0]?.value.stringValue).toBe("gpt-test")
    expect(span?.attributes[1]?.value.stringValue).toBe(
      "https://app.example/.auth/accept-invitation",
    )
    expect(span?.attributes[2]?.value.stringValue).toBe("{email}")
    expect(body.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "ui" } },
      { key: "service.namespace", value: { stringValue: "ctxpipe" } },
      { key: "deployment.environment", value: { stringValue: "pr-343" } },
      {
        key: "rum.sessionId",
        value: { stringValue: "5abd8152fd3ba7e4f4436f9750f5442d" },
      },
    ])
    expect(body.resourceSpans[1]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "ui" } },
      { key: "service.namespace", value: { stringValue: "ctxpipe" } },
      { key: "deployment.environment", value: { stringValue: "pr-343" } },
    ])
    expect(
      body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.body.stringValue,
    ).toBe("see /.auth/api/v1/public/invitations/{invitation} {email}")
    expect(body.resourceLogs[0]?.resource.attributes[0]?.key).toBe(
      "service.name",
    )
  })

  it("sends no part of the invite link's email fragment (CTX-2014)", async () => {
    // The HyperDX SDK puts location.href on each span, and the document load
    // span has http.url. Before the invite page clears the fragment, both hold
    // the invited address, url-encoded. A console line can hold it too.
    const link =
      "https://app.example/invite/v1.payload.sig?utm=crm#email=jane.doe%2Bctx%40example.com"
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        body: JSON.stringify({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      name: "documentLoad",
                      attributes: [
                        { key: "location.href", value: { stringValue: link } },
                        { key: "http.url", value: { stringValue: link } },
                      ],
                    },
                    {
                      name: "console.warn",
                      attributes: [
                        {
                          key: "message",
                          value: {
                            stringValue:
                              "hash #email=jane.doe%2Bctx%40example.com path /invite/v1.payload.sig#email=jane.doe%2Bctx%40example.com",
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    )

    expect(response.status).toBe(200)
    const sent = JSON.stringify(captured?.body)
    expect(sent).not.toContain("jane")
    expect(sent).not.toContain("example.com")
    expect(sent).not.toContain("#email")
    expect(sent).not.toContain("v1.payload.sig")
    const body = captured?.body as
      | {
          resourceSpans: Array<{
            scopeSpans: Array<{
              spans: Array<{
                attributes: Array<{ value: { stringValue: string } }>
              }>
            }>
          }>
        }
      | undefined
    const spans = body?.resourceSpans[0]?.scopeSpans[0]?.spans
    expect(
      spans?.[0]?.attributes.map((attribute) => attribute.value.stringValue),
    ).toEqual([
      "https://app.example/invite/{token}",
      "https://app.example/invite/{token}",
    ])
    expect(spans?.[1]?.attributes[0]?.value.stringValue).toBe(
      "hash {email} path /invite/{token}",
    )
  })

  it("keeps console warn spans and drops console log, info and debug spans", async () => {
    const consoleSpan = (type: string, level = type) => ({
      name: `console.${type}`,
      attributes: [
        { key: "component", value: { stringValue: "console" } },
        { key: "level", value: { stringValue: level } },
      ],
    })
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        body: JSON.stringify({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  scope: { name: "console" },
                  spans: [
                    consoleSpan("info"),
                    consoleSpan("debug"),
                    // `console.log({ level: "warn" })` overwrites the attribute.
                    consoleSpan("log", "warn"),
                    consoleSpan("warn"),
                    { name: "documentLoad", attributes: [] },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    )
    expect(response.status).toBe(200)
    const body = captured?.body as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ name: string }> }>
      }>
    }
    expect(
      body.resourceSpans[0]?.scopeSpans[0]?.spans.map((span) => span.name),
    ).toEqual(["console.warn", "documentLoad"])
  })

  it("posts logs to OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", async () => {
    vi.stubEnv(
      "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
      "http://127.0.0.1:4318/otlp/v1/logs",
    )
    const response = await postSignal(
      "logs",
      sameOriginRequest("https://app.example/.otel/v1/logs", { body: "{}" }),
    )
    expect(response.status).toBe(200)
    expect(captured?.url).toBe("http://127.0.0.1:4318/otlp/v1/logs")
  })

  it("accepts the public origin when the request host is the private UI host", async () => {
    const response = await postSignal(
      "traces",
      proxiedUiRequest({ body: "{}" }),
    )
    expect(response.status).toBe(200)
    expect(upstreamPosts).toBe(1)
  })

  it("admits the public origin only from AUTH_ALLOWED_ORIGINS when AUTH_BASE_URL is the private backend", async () => {
    // Production Terraform sets the UI AUTH_BASE_URL to the private backend.
    vi.stubEnv("AUTH_BASE_URL", "http://backend.railway.internal:8080")
    const fromPublicSite = () =>
      new Request("http://ui.railway.internal:3002/.otel/v1/traces", {
        method: "POST",
        headers: {
          origin: "https://app.example",
          "content-type": "application/json",
          "content-length": "2",
        },
        body: "{}",
      })

    vi.stubEnv("AUTH_ALLOWED_ORIGINS", "")
    const privateOnly = await postSignal("traces", fromPublicSite())
    expect(privateOnly.status).toBe(403)
    expect(upstreamPosts).toBe(0)

    vi.stubEnv(
      "AUTH_ALLOWED_ORIGINS",
      "https://app.example,https://backend.up.railway.app",
    )
    const withPublic = await postSignal("traces", fromPublicSite())
    expect(withPublic.status).toBe(200)
    expect(upstreamPosts).toBe(1)
  })

  it("rejects a request with no Origin", async () => {
    const response = await postSignal(
      "traces",
      new Request("https://app.example/.otel/v1/traces", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "2",
          referer: "https://app.example/org/chat",
        },
        body: "{}",
      }),
    )
    expect(response.status).toBe(403)
    expect(upstreamPosts).toBe(0)
  })

  it("accepts the configured public origin when forwarded proto is the http edge hop", async () => {
    vi.stubEnv("AUTH_BASE_URL", "https://backend-pr-280.up.railway.app")
    const response = await postSignal(
      "traces",
      new Request("http://ui.railway.internal:3002/.otel/v1/traces", {
        method: "POST",
        headers: {
          origin: "https://backend-pr-280.up.railway.app",
          "content-type": "application/json",
          "content-length": "2",
          "x-forwarded-host": "backend-pr-280.up.railway.app",
          "x-forwarded-proto": "http",
        },
        body: "{}",
      }),
    )
    expect(response.status).toBe(200)
    expect(upstreamPosts).toBe(1)
  })

  it("rejects a foreign origin even when forwarded host and proto match that origin", async () => {
    vi.stubEnv("AUTH_BASE_URL", "https://backend-pr-280.up.railway.app")
    const response = await postSignal(
      "traces",
      new Request("http://ui.railway.internal:3002/.otel/v1/traces", {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "content-type": "application/json",
          "content-length": "2",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
        },
        body: "{}",
      }),
    )
    expect(response.status).toBe(403)
    expect(upstreamPosts).toBe(0)
  })

  it("rejects a foreign origin even when the forwarded host is the public site", async () => {
    const response = await postSignal(
      "traces",
      proxiedUiRequest({
        headers: { Origin: "https://evil.example" },
        body: "{}",
      }),
    )
    expect(response.status).toBe(403)
    expect(upstreamPosts).toBe(0)
  })

  it("rejects the private UI origin when the forwarded host is the public site", async () => {
    const response = await postSignal(
      "traces",
      proxiedUiRequest({
        headers: { Origin: "http://ui.railway.internal:3002" },
        body: "{}",
      }),
    )
    expect(response.status).toBe(403)
    expect(upstreamPosts).toBe(0)
  })

  it("404s a signal other than traces or logs", async () => {
    const response = await postSignal(
      "metrics",
      sameOriginRequest("https://app.example/.otel/v1/metrics", { body: "{}" }),
    )
    expect(response.status).toBe(404)
    expect(upstreamPosts).toBe(0)
  })

  it("413s a declared body over 1 MiB", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        headers: { "content-length": String(1024 * 1024 + 1) },
        body: "{}",
      }),
    )
    expect(response.status).toBe(413)
    expect(upstreamPosts).toBe(0)
  })

  it("411s a body with no Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"))
        controller.close()
      },
    })
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        body: stream,
        duplex: "half",
      } as RequestInit),
    )
    expect(response.status).toBe(411)
    expect(upstreamPosts).toBe(0)
  })

  it("415s an encoded body", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        headers: { "content-encoding": "gzip" },
        body: "{}",
      }),
    )
    expect(response.status).toBe(415)
    expect(upstreamPosts).toBe(0)
  })

  it("415s a non-JSON body", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", {
        headers: { "content-type": "application/x-protobuf" },
        body: new Uint8Array([1, 2, 3]),
      }),
    )
    expect(response.status).toBe(415)
    expect(upstreamPosts).toBe(0)
  })

  it("400s malformed JSON", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", { body: "{" }),
    )
    expect(response.status).toBe(400)
    expect(upstreamPosts).toBe(0)
  })

  it("204s an empty JSON body without calling upstream", async () => {
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces"),
    )
    expect(response.status).toBe(204)
    expect(upstreamPosts).toBe(0)
  })

  it("percent-decodes OTLP headers and trims names", async () => {
    vi.stubEnv(
      "OTEL_EXPORTER_OTLP_HEADERS",
      "Authorization=Basic%20abc+def==, a=1, b=2",
    )
    let a: string | null = null
    let b: string | null = null
    server.use(
      http.post("http://127.0.0.1:4318/*", async ({ request }) => {
        upstreamPosts += 1
        a = request.headers.get("a")
        b = request.headers.get("b")
        captured = {
          url: request.url,
          authorization: request.headers.get("authorization"),
          contentType: request.headers.get("content-type"),
          token: request.headers.get("x-token"),
          body: await request.json(),
        }
        return HttpResponse.json({ partialSuccess: {} })
      }),
    )
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", { body: "{}" }),
    )
    expect(response.status).toBe(200)
    expect(captured?.authorization).toBe("Basic abc+def==")
    expect(captured?.contentType).toBe("application/json")
    expect(a).toBe("1")
    expect(b).toBe("2")
  })

  it("502s when the collector connection fails", async () => {
    server.use(http.post("http://127.0.0.1:4318/*", () => HttpResponse.error()))
    const response = await postSignal(
      "traces",
      sameOriginRequest("https://app.example/.otel/v1/traces", { body: "{}" }),
    )
    expect(response.status).toBe(502)
  })

  it("502s after 2s when the collector hangs", async () => {
    vi.useFakeTimers()
    server.use(http.post("http://127.0.0.1:4318/*", () => delay("infinite")))
    try {
      const pending = postSignal(
        "traces",
        sameOriginRequest("https://app.example/.otel/v1/traces", {
          body: "{}",
        }),
      )
      await vi.advanceTimersByTimeAsync(2_000)
      expect((await pending).status).toBe(502)
    } finally {
      vi.useRealTimers()
    }
  })

  it("prefers DEPLOYMENT_ENVIRONMENT, then RAILWAY_ENVIRONMENT_NAME, then the resource attribute, then NODE_ENV", async () => {
    const cases = [
      [
        "pr-343",
        "production",
        "deployment.environment=staging",
        "test",
        "pr-343",
      ],
      ["", "pr-12", "deployment.environment=staging", "test", "pr-12"],
      ["production", "pr-12", "", "test", "pr-12"],
      [
        "",
        "",
        "service.namespace=ctxpipe,deployment.environment=staging",
        "test",
        "staging",
      ],
      ["", "", "", "production", "production"],
      ["", "", "", "test", "development"],
      [
        "",
        "",
        "deployment.environment=first,deployment.environment=pr%2D9",
        "test",
        "pr-9",
      ],
      ["", "", "a=1, b=2,deployment.environment=staging", "test", "staging"],
    ] as const
    for (const [deployment, railway, attributes, nodeEnv, want] of cases) {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", deployment)
      vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", railway)
      vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", attributes)
      vi.stubEnv("NODE_ENV", nodeEnv)
      const response = await postSignal(
        "traces",
        sameOriginRequest("https://app.example/.otel/v1/traces", {
          body: JSON.stringify({ resourceSpans: [{}] }),
        }),
      )
      expect(response.status).toBe(200)
      expect(deploymentOf(captured?.body)).toBe(want)
    }
  })
})

function deploymentOf(body: unknown): string | undefined {
  const attributes = (
    body as {
      resourceSpans?: Array<{
        resource?: {
          attributes?: Array<{
            key: string
            value?: { stringValue?: string }
          }>
        }
      }>
    }
  ).resourceSpans?.[0]?.resource?.attributes
  return attributes?.find((item) => item.key === "deployment.environment")
    ?.value?.stringValue
}
