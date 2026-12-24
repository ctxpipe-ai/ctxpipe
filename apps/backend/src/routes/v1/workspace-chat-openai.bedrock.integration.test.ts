import { OpenAPIHono } from "@hono/zod-openapi"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { recordSpans } from "../../../test/spans.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { closeDb, initDb } from "../../db/client.js"
import {
  beginWorkspaceChatTurn,
  finishWorkspaceChatTurn,
} from "../../domain/workspaces/workspace-chat-otel.js"
import {
  contextStorage,
  withTestRequestLogger,
} from "../../test/hono-test-logger.js"
import {
  type ChatCapabilityFixture,
  seedChatCapability,
} from "../../test/workspace-chat-capability-fixture.js"
import { workspaceChatOpenaiRoutes } from "./workspace-chat-openai.js"

const AUTH_SECRET = "abcdefghijklmnopqrstuvwxyz123456"
const BEDROCK_CHAT_URL =
  "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions"
const MODEL = "openai.gpt-oss-120b-1:0"

const server = useMswServer()
const spans = recordSpans()

type Seen = { body: Record<string, unknown>; headers: Headers }

function bedrockAnswers(answer: () => Response): { seen: Seen[] } {
  const seen: Seen[] = []
  server.use(
    http.post(BEDROCK_CHAT_URL, async ({ request }) => {
      seen.push({
        body: (await request.json()) as Record<string, unknown>,
        headers: request.headers,
      })
      return answer()
    }),
  )
  return { seen }
}

function app(): OpenAPIHono<AppEnv> {
  const env = parseEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://localhost:5432/ctxpipe_test",
    GRAPH_DB_URI: "redis://localhost:6379",
    AUTH_BASE_URL: "https://backend.example.com",
    AUTH_SECRET,
    PORT: "3000",
    MODEL_PROVIDER: "bedrock",
    MODEL_BEDROCK_AWS_REGION: "us-east-1",
    MODEL_FAST_NAME: `${MODEL}?reasoning.effort=low`,
  })
  const routes = new OpenAPIHono<AppEnv>().basePath(
    "/:orgSlug/api/v1/workspace-chat/openai",
  )
  routes.use(contextStorage())
  routes.use(withTestRequestLogger)
  routes.use("*", async (c, next) => {
    c.set("env", env)
    c.set("orgId", "org_1")
    await next()
  })
  routes.route("/", workspaceChatOpenaiRoutes)
  return routes
}

const tools = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file of the Workspace",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
]

let chat: ChatCapabilityFixture | undefined

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for this integration test")
  initDb(process.env.DATABASE_URL)
  chat = await seedChatCapability(AUTH_SECRET)
})

afterAll(async () => {
  await chat?.cleanup()
  await closeDb()
})

afterEach(() => vi.unstubAllEnvs())

async function chatTurn(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  if (!chat) throw new Error("seedChatCapability did not run")
  return app().request(
    "/acme/api/v1/workspace-chat/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await chat.mint()}`,
      },
      body: JSON.stringify(body),
      signal,
    },
  )
}

function sseOf(chunks: unknown[]): string {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`
}

function stubTaskRoleCredentials() {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDFIXTURE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret")
  vi.stubEnv("AWS_SESSION_TOKEN", "fixture-session")
}

describe("workspace chat model proxy on Bedrock", () => {
  it("lists the locked model, so that a sandbox's probe of the proxy passes", async () => {
    if (!chat) throw new Error("seedChatCapability did not run")
    const res = await app().request(
      "/acme/api/v1/workspace-chat/openai/v1/models",
      { headers: { authorization: `Bearer ${await chat.mint()}` } },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      object: "list",
      data: [{ id: MODEL, object: "model" }],
    })
  })

  it("sends the turn with its tools to the Chat Completions API, signed with the task role, and streams the tool call back", async () => {
    stubTaskRoleCredentials()
    const chunks = [
      {
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: '{"path":"AGENTS.md"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      {
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    ]
    const sse = sseOf(chunks)
    const { seen } = bedrockAnswers(
      () =>
        new HttpResponse(sse, {
          headers: { "content-type": "text/event-stream" },
        }),
    )

    const res = await chatTurn({
      model: "ctxpipe/anything",
      stream: true,
      messages: [{ role: "user", content: "What does AGENTS.md say?" }],
      tools,
    })

    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"tool_calls"')
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(text).toContain("data: [DONE]")

    expect(seen).toHaveLength(1)
    const [call] = seen
    expect(call?.body).toMatchObject({
      model: MODEL,
      stream: true,
      stream_options: { include_usage: true },
      tools,
      reasoning_effort: "low",
      // gpt-oss on Bedrock writes its reasoning into the answer text
      // unless the request turns it off.
      include_reasoning: false,
    })
    const authorization = call?.headers.get("authorization") ?? ""
    expect(authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDFIXTURE\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=\S+, Signature=[0-9a-f]{64}$/,
    )
    expect(call?.headers.get("x-amz-security-token")).toBe("fixture-session")
    // The sandbox's run token stays at the proxy.
    expect(JSON.stringify([...(call?.headers.entries() ?? [])])).not.toContain(
      "Bearer",
    )
  })

  // gpt-oss on Bedrock: in about 1 of 20 generations, the model announces a
  // tool call in its hidden reasoning, and Bedrock gives no tool call and no
  // text, only empty deltas and `stop` (CTX-1866).
  const lostGeneration = sseOf([
    { choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
    ...Array.from({ length: 20 }, () => ({
      choices: [{ index: 0, delta: {}, finish_reason: null }],
    })),
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    {
      choices: [],
      usage: {
        prompt_tokens: 12269,
        completion_tokens: 73,
        total_tokens: 12342,
      },
    },
  ])
  const toolCallGeneration = sseOf([
    {
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "read", arguments: '{"path":"AGENTS.md"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ])

  it("asks Bedrock again when a generation ends with no text and no tool call, and streams the next generation", async () => {
    stubTaskRoleCredentials()
    const answers = [lostGeneration, toolCallGeneration]
    const { seen } = bedrockAnswers(
      () =>
        new HttpResponse(answers.shift() ?? "", {
          headers: { "content-type": "text/event-stream" },
        }),
    )

    const res = await chatTurn({
      model: "ctxpipe/anything",
      stream: true,
      messages: [{ role: "user", content: "What does AGENTS.md say?" }],
      tools,
    })

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(toolCallGeneration)
    expect(seen).toHaveLength(2)
    expect(seen[1]?.body).toEqual(seen[0]?.body)
  })

  it("gives back the last generation with no answer after three tries", async () => {
    stubTaskRoleCredentials()
    const { seen } = bedrockAnswers(
      () =>
        new HttpResponse(lostGeneration, {
          headers: { "content-type": "text/event-stream" },
        }),
    )

    const res = await chatTurn({
      model: "ctxpipe/anything",
      stream: true,
      messages: [{ role: "user", content: "What does AGENTS.md say?" }],
      tools,
    })

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(lostGeneration)
    expect(seen).toHaveLength(3)
  })

  it("records each generation that the proxy asked for, with its own span and usage", async () => {
    if (!chat) throw new Error("seedChatCapability did not run")
    stubTaskRoleCredentials()
    const answers = [lostGeneration, toolCallGeneration]
    bedrockAnswers(
      () =>
        new HttpResponse(answers.shift() ?? "", {
          headers: { "content-type": "text/event-stream" },
        }),
    )
    beginWorkspaceChatTurn(chat.conversationId, undefined, {
      orgId: chat.orgId,
    })

    const res = await chatTurn({
      model: "ctxpipe/anything",
      stream: true,
      messages: [{ role: "user", content: "What does AGENTS.md say?" }],
      tools,
    })
    await res.text()

    const summary = finishWorkspaceChatTurn(chat.conversationId)
    expect(
      summary?.generations.map(({ finishReason, tools, deltaKinds }) => ({
        finishReason,
        tools,
        deltaKinds,
      })),
    ).toEqual([
      { finishReason: "stop", tools: [], deltaKinds: { empty: 22 } },
      {
        finishReason: "tool_calls",
        tools: ["read"],
        deltaKinds: { tool_calls: 1, empty: 1 },
      },
    ])
    const generations = spans
      .finishedSpans()
      .filter((span) => span.name.startsWith("generation #"))
    expect(
      generations.map((span) => [
        span.name,
        span.attributes["gen_ai.response.finish_reasons"],
        span.attributes["gen_ai.usage.output_tokens"],
      ]),
    ).toEqual([
      ["generation #0", "stop", 73],
      ["generation #1", "tool_calls", undefined],
    ])
  })

  it("asks no more when the client goes away while the proxy holds a generation", async () => {
    stubTaskRoleCredentials()
    let cancelled = false
    const { seen } = bedrockAnswers(
      () =>
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // Hidden reasoning, then no more bytes.
              controller.enqueue(
                new TextEncoder().encode(
                  sseOf([
                    { choices: [{ index: 0, delta: {}, finish_reason: null }] },
                  ]).replace("data: [DONE]\n\n", ""),
                ),
              )
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    )
    const client = new AbortController()
    const res = chatTurn(
      {
        model: "ctxpipe/anything",
        stream: true,
        messages: [{ role: "user", content: "What does AGENTS.md say?" }],
        tools,
      },
      client.signal,
    )
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    // The proxy reads on for a minute, for the usage, and then stops.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      client.abort()
      await vi.advanceTimersByTimeAsync(60_000)
      await res.then((response) => response.body?.cancel()).catch(() => {})
      await vi.waitFor(() => expect(cancelled).toBe(true))
      // The span exporter of the test ends its export on a timer.
      await vi.runAllTimersAsync()
    } finally {
      vi.useRealTimers()
    }
    expect(seen).toHaveLength(1)
  })

  it("gives back the tool calls of an answer that is not streamed", async () => {
    stubTaskRoleCredentials()
    bedrockAnswers(() =>
      HttpResponse.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: MODEL,
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: '{"path":"README.md"}' },
                },
              ],
            },
          },
        ],
      }),
    )

    const res = await chatTurn({
      messages: [{ role: "user", content: "Read the README." }],
      tools,
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            tool_calls: [{ function: { name: "read" } }],
          },
        },
      ],
    })
  })

  it("passes an error of Bedrock to the sandbox with its status", async () => {
    stubTaskRoleCredentials()
    bedrockAnswers(() =>
      HttpResponse.json(
        {
          error: {
            message: `${MODEL} is not available for this account.`,
            type: "permission_denied_error",
          },
        },
        { status: 403 },
      ),
    )

    const res = await chatTurn({
      messages: [{ role: "user", content: "hi" }],
    })

    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).toContain(
      "is not available for this account",
    )
  })
})
