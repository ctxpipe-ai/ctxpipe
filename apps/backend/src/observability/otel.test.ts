import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api"
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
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

import { contextWithAttributionBag } from "./attribution.js"
import {
  AttributionUrlSpanProcessor,
  backendResource,
  otelDeploymentEnvironment,
  tracedOutgoingFetch,
} from "./otel.js"

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [
    new AttributionUrlSpanProcessor(),
    new SimpleSpanProcessor(exporter),
  ],
})

beforeAll(() => {
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    }),
  )
  provider.register()
})

beforeEach(() => {
  exporter.reset()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await provider.shutdown()
})

describe("outgoing fetch spans", () => {
  it("does not create a root client span", async () => {
    const response = await tracedOutgoingFetch(
      async () => new Response(null, { status: 204 }),
      "https://example.com/reset?token=SECRET",
    )
    expect(response.status).toBe(204)
    expect(
      exporter
        .getFinishedSpans()
        .filter((span) => span.kind === SpanKind.CLIENT),
    ).toHaveLength(0)
  })

  it("skips a configured OTLP export URL", async () => {
    vi.stubEnv(
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "https://telemetry.ctxpipe.ai/v1/traces",
    )
    const parent = trace.getTracer("test").startSpan("request")
    try {
      await context.with(trace.setSpan(context.active(), parent), async () => {
        await tracedOutgoingFetch(
          async () => new Response(null, { status: 200 }),
          "https://telemetry.ctxpipe.ai/v1/traces?timeout=1",
        )
        await tracedOutgoingFetch(
          async () => new Response(null, { status: 200 }),
          "https://example.com/v1/traces",
        )
      })
    } finally {
      parent.end()
    }
    const clients = exporter
      .getFinishedSpans()
      .filter((span) => span.kind === SpanKind.CLIENT)
    expect(clients.map((span) => span.attributes["url.full"])).toEqual([
      "https://example.com/v1/traces",
    ])
  })

  it("sends traceparent everywhere and baggage only to internal origins", async () => {
    vi.stubEnv("CODESEARCH_URL", "http://codesearch.internal:3001")
    const seen: {
      url: string
      baggage: string | null
      traceparent: string | null
    }[] = []
    const capture = async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(
        input instanceof Request ? input.headers : init?.headers,
      )
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      seen.push({
        url: raw,
        baggage: headers.get("baggage"),
        traceparent: headers.get("traceparent"),
      })
      return new Response(null, { status: 204 })
    }
    const parent = trace.getTracer("test").startSpan("request")
    const { context: withBag, bag } = contextWithAttributionBag(
      trace.setSpan(context.active(), parent),
    )
    bag.set("enduser.id", "user_1")
    bag.set("ctxpipe.org.id", "org_1")
    bag.set("ctxpipe.org.slug", "acme-corp")
    bag.set("ctxpipe.api_key.id", "key_1")
    bag.set("ctxpipe.conversation.id", "conv_1")
    try {
      await context.with(withBag, async () => {
        await tracedOutgoingFetch(
          capture,
          "https://api.openai.com/v1/chat/completions",
          { method: "POST" },
        )
        await tracedOutgoingFetch(
          capture,
          "http://codesearch.internal:3001/search",
        )
        await tracedOutgoingFetch(
          capture,
          "http://api.railway.internal:8080/health",
        )
        await tracedOutgoingFetch(capture, "http://127.0.0.1:3001/health")
        await tracedOutgoingFetch(capture, "http://[::1]:3001/health")
      })
    } finally {
      parent.end()
    }

    const external = seen.find((entry) => entry.url.includes("api.openai.com"))
    expect(external?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(external?.baggage ?? "").not.toContain("enduser.id")
    expect(external?.baggage ?? "").not.toContain("acme-corp")

    for (const url of [
      "http://codesearch.internal:3001/search",
      "http://api.railway.internal:8080/health",
      "http://127.0.0.1:3001/health",
      "http://[::1]:3001/health",
    ]) {
      const internal = seen.find((entry) => entry.url === url)
      expect(internal?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      expect(internal?.baggage).toContain("enduser.id=user_1")
      expect(internal?.baggage).toContain("ctxpipe.org.slug=acme-corp")
    }

    const codesearchSpan = exporter
      .getFinishedSpans()
      .find(
        (span) =>
          span.attributes["url.full"] ===
          "http://codesearch.internal:3001/search",
      )
    expect(codesearchSpan?.instrumentationScope.name).toBe("ctxpipe-backend")
    expect(codesearchSpan?.name).toBe("HTTP GET")
    expect(codesearchSpan?.parentSpanContext?.spanId).toBe(
      parent.spanContext().spanId,
    )
    const spanContext = codesearchSpan?.spanContext()
    const codesearch = seen.find((entry) =>
      entry.url.includes("codesearch.internal"),
    )
    expect(codesearch?.traceparent).toBe(
      `00-${spanContext?.traceId}-${spanContext?.spanId}-01`,
    )
  })

  it("passes a Request through and sends trace headers in init", async () => {
    let received: { input: RequestInfo | URL; init?: RequestInit } | undefined
    const request = new Request(
      "http://ui.railway.internal:3002/.otel/v1/traces",
      {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      },
    )
    const parent = trace.getTracer("test").startSpan("request")
    await context.with(trace.setSpan(context.active(), parent), () =>
      tracedOutgoingFetch(async (input, init) => {
        received = { input, init }
        return new Response(null, { status: 204 })
      }, request),
    )
    parent.end()
    expect(received?.input).toBe(request)
    const headers = new Headers(received?.init?.headers)
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("traceparent")).toMatch(/^00-/)
  })

  it("records a child client span without the query string", async () => {
    const parent = trace.getTracer("test").startSpan("request")
    await context.with(trace.setSpan(context.active(), parent), async () => {
      const response = await tracedOutgoingFetch(
        async () => new Response("ok", { status: 200 }),
        "https://user:pass@example.com/v1/files?token=SECRET#frag",
      )
      expect(response.status).toBe(200)
    })
    parent.end()
    const client = exporter
      .getFinishedSpans()
      .find((span) => span.kind === SpanKind.CLIENT)
    expect(client?.attributes["url.full"]).toBe("https://example.com/v1/files")
    expect(client?.attributes["url.path"]).toBe("/v1/files")
    expect(String(client?.attributes["url.full"])).not.toContain("?")
    expect(String(client?.attributes["url.path"])).not.toContain("?")
    expect(JSON.stringify(client?.attributes)).not.toContain("SECRET")
    expect(JSON.stringify(client?.attributes)).not.toContain("user:pass")
    expect(client?.parentSpanContext?.spanId).toBe(parent.spanContext().spanId)
  })
})

describe("span URL attributes", () => {
  it.each([
    [
      "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/project/ENG",
      "https://api.atlassian.com/ex/jira/{site}/rest/api/3/project/{id}",
    ],
    [
      "https://acme.atlassian.net/gateway/api/ex/jira/cloud-1/rest/api/3/issue/10001/comment?startAt=0",
      "https://{site}.atlassian.net/gateway/api/ex/jira/{site}/rest/api/3/issue/{id}/comment",
    ],
    [
      "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/bulkfetch",
      "https://api.atlassian.com/ex/jira/{site}/rest/api/3/issue/bulkfetch",
    ],
    [
      "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/project/search?startAt=0",
      "https://api.atlassian.com/ex/jira/{site}/rest/api/3/project/search",
    ],
  ])("names no Jira site, project or issue for %s", async (url, recorded) => {
    const parent = trace.getTracer("test").startSpan("request")
    await context.with(trace.setSpan(context.active(), parent), () =>
      tracedOutgoingFetch(async () => new Response(null), url),
    )
    parent.end()
    const client = exporter
      .getFinishedSpans()
      .find((span) => span.kind === SpanKind.CLIENT)
    expect(client?.attributes["url.full"]).toBe(recorded)
    expect(JSON.stringify(client?.attributes)).not.toMatch(
      /cloud-1|acme|ENG|10001/,
    )
  })

  it("strips the query from url.full and url.path and redacts secret paths", () => {
    const token = "RVPATHPROBE1790327887NOTASECRET"
    const span = trace.getTracer("ctxpipe-backend").startSpan("GET /.auth", {
      kind: SpanKind.SERVER,
      attributes: {
        "url.full": `https://user:pass@example.com/.auth/reset-password/${token}?x=1#f`,
        "url.path": `/.auth/reset-password/${token}?x=1`,
      },
    })
    span.end()
    const finished = exporter
      .getFinishedSpans()
      .find((item) => item.name === "GET /.auth")
    expect(finished?.attributes["url.full"]).toBe(
      "https://example.com/.auth/reset-password/{token}",
    )
    expect(finished?.attributes["url.path"]).toBe(
      "/.auth/reset-password/{token}",
    )
    expect(String(finished?.attributes["url.full"])).not.toContain("?")
    expect(String(finished?.attributes["url.path"])).not.toContain("?")
    expect(JSON.stringify(finished?.attributes)).not.toContain(token)
  })
})

describe("exported exceptions", () => {
  it("drops drizzle params from the exception event and the status message", () => {
    const span = trace.getTracer("test").startSpan("query")
    const error = new Error(
      'Failed query: insert into "repositories" ("git_url") values ($1)\nparams: user@example.com token=SECRET',
    )
    span.recordException(error)
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
    span.end()

    const finished = exporter
      .getFinishedSpans()
      .find((candidate) => candidate.name === "query")
    const dumped = JSON.stringify({
      status: finished?.status.message,
      events: finished?.events,
    })
    expect(dumped).not.toContain("params:")
    expect(dumped).not.toContain("user@example.com")
    expect(dumped).not.toContain("token=SECRET")
    expect(finished?.status.message).toContain("Failed query:")
    expect(finished?.events[0]?.attributes?.["exception.message"]).toBe(
      finished?.status.message,
    )
  })

  it("leaves an ordinary exception message unchanged", () => {
    const span = trace.getTracer("test").startSpan("sync")
    span.recordException(new Error("sync failed"))
    span.setStatus({ code: SpanStatusCode.ERROR, message: "sync failed" })
    span.end()
    const finished = exporter
      .getFinishedSpans()
      .find((candidate) => candidate.name === "sync")
    expect(finished?.status.message).toBe("sync failed")
    expect(finished?.events[0]?.attributes?.["exception.message"]).toBe(
      "sync failed",
    )
  })
})

describe("backend resource", () => {
  it("reads deployment.environment from OTEL_RESOURCE_ATTRIBUTES", () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment=staging")
    expect(otelDeploymentEnvironment()).toBe("staging")
    const localExporter = new InMemorySpanExporter()
    const localProvider = new NodeTracerProvider({
      resource: backendResource(),
      spanProcessors: [new SimpleSpanProcessor(localExporter)],
    })
    const span = localProvider.getTracer("test").startSpan("resource-check")
    span.end()
    const finished = localExporter.getFinishedSpans()[0]
    expect(finished?.resource.attributes["deployment.environment"]).toBe(
      "staging",
    )
    expect(finished?.resource.attributes["service.namespace"]).toBe("ctxpipe")
  })

  it("prefers DEPLOYMENT_ENVIRONMENT over resource attributes", () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "pr-9")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment=staging")
    expect(otelDeploymentEnvironment()).toBe("pr-9")
    expect(backendResource().attributes["deployment.environment"]).toBe("pr-9")
    expect(backendResource().attributes["service.namespace"]).toBe("ctxpipe")
  })
})
