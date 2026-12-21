import { createServer, type Server } from "node:http"

import { OpenAPIHono } from "@hono/zod-openapi"
import { context, ROOT_CONTEXT } from "@opentelemetry/api"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { recordSpans } from "../../../test/spans.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import {
  applyAttribution,
  contextWithAttributionBag,
} from "../../observability/attribution.js"
import {
  cohereEmbedAnswer,
  startFakeBedrockRuntime,
} from "../../test/bedrock-runtime.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"

const spans = recordSpans()

let openaiRoutes: typeof import("./openai.js").openaiRoutes

beforeAll(async () => {
  ;({ openaiRoutes } = await import("./openai.js"))
})

type UpstreamHandler = (req: {
  url: string
  method: string
  body: unknown
  authorization: string | undefined
}) => { status?: number; body?: unknown; raw?: string; contentType?: string }

function startUpstream(handler: UpstreamHandler): Promise<{
  origin: string
  close: () => Promise<void>
  server: Server
}> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let buffer = ""
      req.setEncoding("utf8")
      req.on("data", (chunk) => (buffer += chunk))
      req.on("end", () => {
        const body = buffer.length > 0 ? JSON.parse(buffer) : undefined
        const result = handler({
          url: req.url ?? "",
          method: req.method ?? "GET",
          body,
          authorization: req.headers.authorization,
        })
        res.statusCode = result.status ?? 200
        res.setHeader("content-type", result.contentType ?? "application/json")
        if (result.raw !== undefined) {
          res.end(result.raw)
        } else {
          res.end(JSON.stringify(result.body ?? {}))
        }
      })
    })
    server.listen({ port: 0, host: "127.0.0.1" }, () => {
      const address = server.address()
      if (!address || typeof address !== "object") {
        reject(new Error("could not start upstream"))
        return
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r())
          }),
        server,
      })
    })
  })
}

type AppOpts = {
  authed?: boolean
  orgId?: string | null
  upstreamUrl?: string
  apiKey?: string
  modelProvider?: string
  bedrockRegion?: string
  allowedChatModels?: string[]
  allowedEmbeddingModels?: string[]
}

function appWithRoutes(opts: AppOpts): OpenAPIHono<AppEnv> {
  const env: Partial<Record<string, string>> = {
    AUTH_BASE_URL: "https://backend.example.com",
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://fixture:fixture@localhost:5432/fixture",
    AUTH_SECRET: "fixture-openai-proxy-secret-minimum-32-chars",
  }
  if (opts.upstreamUrl) env.MODEL_PROVIDER_URL = opts.upstreamUrl
  if (opts.apiKey) env.MODEL_PROVIDER_API_KEY = opts.apiKey
  // No MODEL_PROVIDER is the default (CTX-2079).
  env.MODEL_PROVIDER = opts.modelProvider ?? "openai-like"
  if (opts.bedrockRegion) env.MODEL_BEDROCK_AWS_REGION = opts.bedrockRegion
  const chat = opts.allowedChatModels ?? ["gpt-5.4-nano", "gpt-5.4-mini"]
  if (chat[0]) env.MODEL_FAST_NAME = chat[0]
  if (chat[1]) env.MODEL_MEDIUM_NAME = chat[1]
  if (chat[2]) env.MODEL_HIGH_NAME = chat[2]
  const embeddings = opts.allowedEmbeddingModels ?? ["text-embedding-3-small"]
  if (embeddings[0]) env.MODEL_EMBEDDING_NAME = embeddings[0]

  const parsedEnv = parseEnv(env)
  const app = new OpenAPIHono<AppEnv>().basePath("/:orgSlug/api/v1/openai")
  app.use(contextStorage())
  app.use(withTestRequestLogger)
  app.use("*", async (c, next) => {
    c.set("env", parsedEnv)
    if (opts.authed) {
      c.set("user", {
        id: "user_test",
        email: "test@example.com",
      } as AppEnv["Variables"]["user"])
      c.set("session", {
        id: "sess_test",
        userId: "user_test",
      } as AppEnv["Variables"]["session"])
    } else {
      c.set("user", null)
      c.set("session", null)
    }
    c.set("orgSlug", c.req.param("orgSlug") ?? null)
    c.set("orgId", opts.orgId ?? null)
    await next()
  })
  app.route("/", openaiRoutes)
  return app
}

describe("the model cost of the generic routes", () => {
  it.each([
    {
      name: "openai.chat",
      path: "/chat/completions",
      body: {
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "Hi" }],
      },
      answer: {
        body: { choices: [], usage: { prompt_tokens: 7, cost: 0.5 } },
      },
      forwarded: {
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "Hi" }],
      },
    },
    {
      name: "openai.chat",
      path: "/chat/completions",
      body: {
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
      },
      answer: {
        raw: 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":7,"cost":0.5}}\n\ndata: [DONE]\n\n',
        contentType: "text/event-stream",
      },
      forwarded: { stream: true, stream_options: { include_usage: true } },
    },
    {
      name: "openai.embeddings",
      path: "/embeddings",
      body: { model: "text-embedding-3-small", input: "text" },
      answer: {
        body: {
          data: [{ embedding: [0.1] }],
          usage: { prompt_tokens: 7, cost: 0.5 },
        },
      },
      forwarded: { input: "text" },
    },
  ])(
    "is on the span $name of the organization ($path, $body.stream)",
    async ({ name, path, body, answer, forwarded }) => {
      const seen: unknown[] = []
      const gateway = await startUpstream((req) => {
        seen.push(req.body)
        return answer
      })
      try {
        const app = appWithRoutes({
          authed: true,
          orgId: "org_1",
          upstreamUrl: gateway.origin,
          apiKey: "upstream-key",
        })
        const { context: bagContext } = contextWithAttributionBag(ROOT_CONTEXT)
        const response = await context.with(bagContext, async () => {
          applyAttribution({ "ctxpipe.org.id": "org_1" })
          return app.request(`/acme/api/v1/openai/v1${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        })
        expect(response.status).toBe(200)
        await response.text()
      } finally {
        await gateway.close()
      }
      expect(seen).toMatchObject([forwarded])
      expect(spans.spanNamed(name)?.attributes).toMatchObject({
        "ctxpipe.org.id": "org_1",
        "gen_ai.request.model": body.model,
        "gen_ai.usage.input_tokens": 7,
        "gen_ai.usage.cost": 0.5,
      })
    },
  )
})

it("records the cost of a stream that the client stops, from the generation record", async () => {
  let lookups = 0
  const gateway = setupServer(
    http.post("https://gateway.test/v1/chat/completions", () => {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) =>
          // The stream stays open after this part of a line.
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"cho',
            ),
          ),
      })
      return new HttpResponse(stream, {
        headers: {
          "content-type": "text/event-stream",
          "x-generation-id": "gen-1",
        },
      })
    }),
    http.get("https://gateway.test/v1/generation", ({ request }) => {
      lookups += 1
      // The record comes after the first lookup.
      if (
        lookups === 1 ||
        new URL(request.url).searchParams.get("id") !== "gen-1"
      )
        return new HttpResponse(null, { status: 404 })
      return HttpResponse.json({
        data: {
          total_cost: 0.25,
          is_byok: true,
          upstream_inference_cost: 0.5,
          native_tokens_prompt: 7,
          native_tokens_completion: 3,
        },
      })
    }),
  )
  gateway.listen({ onUnhandledFrame: "error" })
  try {
    const response = await appWithRoutes({
      authed: true,
      orgId: "org_1",
      upstreamUrl: "https://gateway.test",
      apiKey: "upstream-key",
      modelProvider: "openrouter",
    }).request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        // Only the base model goes on the span.
        model: "gpt-5.4-nano?note=private",
        stream: true,
        // Not an object: it is left out.
        stream_options: "x",
        messages: [{ role: "user", content: "Hi" }],
      }),
    })
    const reader = response.body?.getReader()
    await reader?.read()
    await reader?.cancel()
    await vi.waitFor(
      () =>
        expect(spans.spanNamed("openai.chat")?.attributes).toMatchObject({
          "gen_ai.request.model": "gpt-5.4-nano",
          "http.response.status_code": 499,
          "gen_ai.usage.input_tokens": 7,
          "gen_ai.usage.output_tokens": 3,
          "gen_ai.usage.cost": 0.75,
        }),
      { timeout: 5_000 },
    )
  } finally {
    gateway.close()
  }
}, 10_000)

it("puts no model name on the span when no embedding model is configured", async () => {
  const gateway = await startUpstream(() => ({ status: 400, body: {} }))
  try {
    const response = await appWithRoutes({
      authed: true,
      orgId: "org_1",
      upstreamUrl: gateway.origin,
      apiKey: "upstream-key",
      allowedEmbeddingModels: [],
    }).request("/acme/api/v1/openai/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "private text", input: "text" }),
    })
    await response.text()
  } finally {
    await gateway.close()
  }
  const span = spans.spanNamed("openai.embeddings")
  expect(span?.attributes["http.response.status_code"]).toBe(400)
  expect(span?.attributes["gen_ai.request.model"]).toBeUndefined()
})

describe("v1/openai proxy", () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>> | null = null

  beforeEach(() => {
    upstream = null
  })
  afterEach(async () => {
    if (upstream) {
      await upstream.close()
      upstream = null
    }
  })

  it("returns 401 when no user/session is set (signed-out)", async () => {
    const app = appWithRoutes({ authed: false, orgId: "org_acme" })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(401)
  })

  it("returns 404 when the org slug isn't bound (withNetworkOrgContext upstream sets orgId=null)", async () => {
    const app = appWithRoutes({ authed: true, orgId: null })
    const res = await app.request(
      "/missing/api/v1/openai/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.4-nano",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    )
    expect(res.status).toBe(404)
  })

  it("returns 503 with a structured payload when no upstream API key is configured", async () => {
    const app = appWithRoutes({ authed: true, orgId: "org_acme" })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(503)
    const body = (await res.json()) as {
      status: string
      reason: string
      message: string
    }
    expect(body.status).toBe("enhanced-memory-unavailable")
    expect(body.reason).toBe("no-upstream-key")
    expect(body.message).toMatch(/MODEL_PROVIDER_API_KEY/)
    expect(body.message).toMatch(/MODEL_PROVIDER=bedrock/)
  })

  it("rejects models not in the allowlist with 400", async () => {
    upstream = await startUpstream(() => ({ body: { ok: true } }))
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
      allowedChatModels: ["gpt-5.4-nano"],
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-banned",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: string
      allowedModels: string[]
    }
    expect(body.error).toMatch(/model not allowed/i)
    expect(body.allowedModels).toContain("gpt-5.4-nano")
  })

  it("allows chat when request model matches configured spec base id", async () => {
    let seen: { body?: unknown } = {}
    upstream = await startUpstream((req) => {
      seen = req
      return {
        body: {
          id: "chatcmpl-spec",
          choices: [{ message: { role: "assistant", content: "ok" } }],
        },
      }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
      allowedChatModels: [
        "openai/gpt-5.5?reasoning.effort=low",
        "openai/gpt-5.5?reasoning.effort=medium",
        "openai/gpt-5.5?reasoning.effort=high",
      ],
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-5.5",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(200)
    expect(seen.body).toMatchObject({ model: "openai/gpt-5.5" })
  })

  it("returns base model ids in allowlist error when specs include query params", async () => {
    upstream = await startUpstream(() => ({ body: { ok: true } }))
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
      allowedChatModels: [
        "openai/gpt-5.5?reasoning.effort=low",
        "openai/gpt-5.5?reasoning.effort=medium",
      ],
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-banned",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { allowedModels: string[] }
    expect(body.allowedModels).toEqual(["openai/gpt-5.5"])
  })

  it("forwards chat completions to upstream with the server-side API key", async () => {
    let seen: {
      authorization?: string
      url?: string
      body?: unknown
    } = {}
    upstream = await startUpstream((req) => {
      seen = req
      return {
        body: {
          id: "chatcmpl-1",
          choices: [{ message: { role: "assistant", content: "hi back" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        },
      }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream-secret",
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ctxpipe-user-token",
      },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(200)
    expect(seen.authorization).toBe("Bearer sk-upstream-secret")
    expect(seen.url).toBe("/v1/chat/completions")
    expect(seen.body).toMatchObject({ model: "gpt-5.4-nano" })
    const body = (await res.json()) as { id: string }
    expect(body.id).toBe("chatcmpl-1")
  })

  it("passes streaming SSE bodies through unchanged", async () => {
    const sse = [
      `data: {"id":"x","choices":[{"delta":{"content":"hello"}}]}`,
      ``,
      `data: {"id":"x","choices":[{"delta":{"content":" world"}}]}`,
      ``,
      `data: [DONE]`,
      ``,
    ].join("\n")
    upstream = await startUpstream(() => ({
      contentType: "text/event-stream",
      raw: sse,
    }))
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const text = await res.text()
    expect(text).toContain(`"delta":{"content":"hello"}`)
    expect(text).toContain(`[DONE]`)
  })

  it("forwards embedding calls to /v1/embeddings", async () => {
    let seen: {
      url?: string
      authorization?: string
      body?: unknown
    } = {}
    upstream = await startUpstream((req) => {
      seen = req
      return {
        body: {
          object: "list",
          data: [{ embedding: [0.1, 0.2], index: 0 }],
        },
      }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    const res = await app.request("/acme/api/v1/openai/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "text-embedding-3-small",
        input: "hello",
      }),
    })
    expect(res.status).toBe(200)
    expect(seen.url).toBe("/v1/embeddings")
    expect(seen.authorization).toBe("Bearer sk-upstream")
    expect(seen.body).toMatchObject({ model: "text-embedding-3-small" })
    const body = (await res.json()) as { data: Array<{ embedding: number[] }> }
    expect(body.data[0]?.embedding).toEqual([0.1, 0.2])
  })

  it.each(["/v1/chat/completions", "/v1/embeddings"])(
    "puts the provider block of ADR-070 over the provider fields of the client on %s to OpenRouter, and drops its plugins, fallback models and route",
    async (path) => {
      vi.stubEnv("MODEL_PROVIDER_ALLOWLIST", "openai,azure")
      const seen: unknown[] = []
      upstream = await startUpstream((req) => {
        seen.push(req.body)
        return { body: {} }
      })
      const app = appWithRoutes({
        authed: true,
        orgId: "org_acme",
        upstreamUrl: upstream.origin,
        apiKey: "sk-upstream",
        modelProvider: "openrouter",
      })
      try {
        const res = await app.request(`/acme/api/v1/openai${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model:
              path === "/v1/embeddings"
                ? "text-embedding-3-small"
                : "gpt-5.4-nano",
            messages: [{ role: "user", content: "hi" }],
            input: "hi",
            provider: { zdr: false, only: ["deepinfra"], sort: "price" },
            // A web search or a file parser sends the content to another
            // service, past the provider filters.
            plugins: [{ id: "web" }, { id: "file-parser" }],
            models: ["vendor/other-model"],
            route: "fallback",
          }),
        })
        expect(res.status).toBe(200)
      } finally {
        vi.unstubAllEnvs()
      }
      expect(seen[0]).toMatchObject({
        provider: {
          data_collection: "deny",
          zdr: true,
          only: ["openai", "azure"],
          sort: "price",
        },
      })
      expect(seen[0]).not.toHaveProperty("plugins")
      expect(seen[0]).not.toHaveProperty("models")
      expect(seen[0]).not.toHaveProperty("route")
    },
  )

  it("refuses a model with the :online variant, which adds a web search", async () => {
    upstream = await startUpstream(() => ({ body: {} }))
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
      modelProvider: "openrouter",
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano:online",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(400)
  })

  it("sends no provider block to an upstream that is not OpenRouter", async () => {
    let seen: unknown
    upstream = await startUpstream((req) => {
      seen = req.body
      return { body: {} }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(seen).not.toHaveProperty("provider")
  })

  it("refuses a chat message part that the scrubber cannot read, such as a file", async () => {
    let called = false
    upstream = await startUpstream(() => {
      called = true
      return { body: {} }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "file",
                file: { file_data: "data:application/pdf;base64,JVBERi0=" },
              },
            ],
          },
        ],
      }),
    })
    expect(res.status).toBe(400)
    expect(called).toBe(false)
  })

  it("refuses an embedding input of token ids, which the scrubber cannot read", async () => {
    let called = false
    upstream = await startUpstream(() => {
      called = true
      return { body: {} }
    })
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    for (const input of [[1, 2, 3], [[1, 2, 3]]]) {
      const res = await app.request("/acme/api/v1/openai/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "text-embedding-3-small", input }),
      })
      expect(res.status).toBe(400)
    }
    expect(called).toBe(false)
  })

  it("handles Bedrock embeddings through the Bedrock embedding adapter", async () => {
    // The AWS SDK sends InvokeModel over HTTP/2: a local HTTP/2 server is
    // the Bedrock endpoint.
    const fake = await startFakeBedrockRuntime((request) =>
      cohereEmbedAnswer(request.body, () => new Array(1536).fill(0.03)),
    )
    try {
      const app = appWithRoutes({
        authed: true,
        orgId: "org_acme",
        modelProvider: "bedrock",
        bedrockRegion: "us-east-1",
        allowedEmbeddingModels: ["cohere.embed-v4:0"],
      })
      const res = await app.request("/acme/api/v1/openai/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "cohere.embed-v4:0",
          input: "hello",
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        data: Array<{ embedding: number[] }>
      }
      expect(body.data[0]?.embedding).toHaveLength(2000)
    } finally {
      await fake.close()
    }
    expect(fake.requests.map((request) => request.url)).toEqual([
      "/model/cohere.embed-v4%3A0/invoke",
    ])
  })

  it("surfaces upstream 4xx responses to the caller", async () => {
    upstream = await startUpstream(() => ({
      status: 429,
      body: { error: { message: "rate limited" } },
    }))
    const app = appWithRoutes({
      authed: true,
      orgId: "org_acme",
      upstreamUrl: upstream.origin,
      apiKey: "sk-upstream",
    })
    const res = await app.request("/acme/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(429)
  })
})
