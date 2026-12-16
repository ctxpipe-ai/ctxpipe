import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { chat } from "@tanstack/ai"
import { BaseTextAdapter } from "@tanstack/ai/adapters"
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

import { AttributionUrlSpanProcessor } from "../../observability/otel.js"
import {
  beginWorkspaceChatProxyGeneration,
  beginWorkspaceChatTurn,
  finishWorkspaceChatTurn,
  iterateInWorkspaceChatTurn,
  markWorkspaceChatFirstShownToken,
  recordWorkspaceChatProxyGeneration,
  workspaceChatOtelMiddleware,
} from "./workspace-chat-otel.js"

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [
    new AttributionUrlSpanProcessor(),
    new SimpleSpanProcessor(exporter),
  ],
})

beforeAll(() => {
  provider.register()
})

beforeEach(() => {
  exporter.reset()
})

afterAll(async () => {
  await provider.shutdown()
})

function proxyRequest(fn: () => void): string {
  const span = trace
    .getTracer("test")
    .startSpan("POST /v1/chat/completions", { kind: SpanKind.SERVER })
  context.with(trace.setSpan(context.active(), span), fn)
  span.end()
  return span.spanContext().spanId
}

describe("workspace chat turn trace", () => {
  it("joins the generations, the tools, and the TanStack chat span under one attributed turn root", async () => {
    // The socket has no auth attribution: the owner names the sender.
    const turnContext = beginWorkspaceChatTurn("conv_trace", "run_trace", {
      orgId: "org_1",
      orgSlug: "acme",
      workspaceId: "ws_1",
      userId: "user_1",
      source: "ui",
    })
    async function* chatBody() {
      trace.getTracer("tanstack").startSpan("chat test-model").end()
      yield 1
    }
    for await (const _ of iterateInWorkspaceChatTurn(turnContext, chatBody())) {
      /* drain */
    }
    const firstProxy = proxyRequest(() => {
      const span = beginWorkspaceChatProxyGeneration("run_trace", {
        orgId: "org_1",
      })
      recordWorkspaceChatProxyGeneration("run_trace", {
        span,
        orgId: "org_1",
        ttfbMs: 10,
        durationMs: 20,
        finishReason: "tool_calls",
        tools: ["read"],
      })
    })
    proxyRequest(() => {
      const span = beginWorkspaceChatProxyGeneration("run_trace", {
        orgId: "org_1",
      })
      recordWorkspaceChatProxyGeneration("run_trace", {
        span,
        orgId: "org_1",
        ttfbMs: 10,
        durationMs: 20,
        finishReason: "stop",
        tools: [],
      })
    })
    finishWorkspaceChatTurn("run_trace")

    const spans = exporter.getFinishedSpans()
    const byName = (name: string) => spans.find((span) => span.name === name)
    const root = byName("workspace-chat.turn")
    expect(root).toBeDefined()
    expect(root?.parentSpanContext).toBeUndefined()
    expect(root?.attributes).toMatchObject({
      "ctxpipe.org.id": "org_1",
      "ctxpipe.org.slug": "acme",
      "ctxpipe.workspace.id": "ws_1",
      "ctxpipe.conversation.id": "conv_trace",
      "enduser.id": "user_1",
      "ctxpipe.actor.type": "user",
      "workspace_chat.source": "ui",
    })
    const traceId = root?.spanContext().traceId
    const rootId = root?.spanContext().spanId
    for (const name of [
      "generation #0",
      "generation #1",
      "tool read",
      "chat test-model",
    ]) {
      const span = byName(name)
      expect(span, name).toBeDefined()
      expect(span?.spanContext().traceId, name).toBe(traceId)
      expect(span?.parentSpanContext?.spanId, name).toBe(rootId)
      expect(span?.attributes, name).toMatchObject({
        "ctxpipe.org.id": "org_1",
        "ctxpipe.org.slug": "acme",
        "ctxpipe.conversation.id": "conv_trace",
        "enduser.id": "user_1",
      })
    }
    expect(
      byName("generation #0")?.links.map((link) => link.context.spanId),
    ).toEqual([firstProxy])
  })
})

describe("workspace chat otel turn summary", () => {
  it("keeps the cost of a call that a second call and the end of the turn overlap", () => {
    beginWorkspaceChatTurn("conv_cost", "run_cost")
    const first = beginWorkspaceChatProxyGeneration("run_cost")
    const second = beginWorkspaceChatProxyGeneration("run_cost")
    finishWorkspaceChatTurn("run_cost")
    for (const [span, cost] of [
      [first, 0.1],
      [second, 0.2],
    ] as const)
      recordWorkspaceChatProxyGeneration("run_cost", {
        span,
        ttfbMs: 1,
        durationMs: 1,
        finishReason: "stop",
        tools: [],
        usage: { cost },
      })
    expect(
      exporter
        .getFinishedSpans()
        .filter((span) => span.name.startsWith("generation"))
        .map((span) => span.attributes["gen_ai.usage.cost"]),
    ).toEqual([0.1, 0.2])
  })

  it("records generation loops and the tool gap before the next completion", () => {
    beginWorkspaceChatTurn("conv_otel", "run_otel")
    recordWorkspaceChatProxyGeneration("run_otel", {
      span: beginWorkspaceChatProxyGeneration("run_otel"),
      ttfbMs: 80,
      durationMs: 200,
      finishReason: "tool_calls",
      tools: ["bash"],
    })
    const span = beginWorkspaceChatProxyGeneration("run_otel")
    recordWorkspaceChatProxyGeneration("run_otel", {
      span,
      ttfbMs: 40,
      durationMs: 90,
      finishReason: "stop",
      tools: [],
      text: "This repo is a TypeScript monorepo.",
    })
    markWorkspaceChatFirstShownToken("run_otel")
    const summary = finishWorkspaceChatTurn("run_otel")
    expect(summary?.loops).toBe(2)
    expect(summary?.generations.map((item) => item.finishReason)).toEqual([
      "tool_calls",
      "stop",
    ])
    expect(summary?.generations.at(-1)?.text).toBe(
      "This repo is a TypeScript monorepo.",
    )
    expect(summary?.tools.map((item) => item.name)).toEqual(["bash"])
    expect(summary?.ttftMs).toBeGreaterThanOrEqual(0)
  })

  it("records the content length and the delta kinds of each generation, not its text (CTX-1786)", () => {
    beginWorkspaceChatTurn("conv_kinds", "run_kinds")
    const span = beginWorkspaceChatProxyGeneration("run_kinds")
    recordWorkspaceChatProxyGeneration("run_kinds", {
      span,
      ttfbMs: 700,
      durationMs: 1800,
      finishReason: "stop",
      tools: [],
      deltaKinds: { empty: 70 },
    })
    const second = beginWorkspaceChatProxyGeneration("run_kinds")
    recordWorkspaceChatProxyGeneration("run_kinds", {
      span: second,
      ttfbMs: 40,
      durationMs: 90,
      finishReason: "stop",
      tools: [],
      text: "The beta tag.",
      deltaKinds: { empty: 3, content: 2 },
    })
    const summary = finishWorkspaceChatTurn("run_kinds")
    expect(
      summary?.generations.map(({ contentChars, deltaKinds }) => ({
        contentChars,
        deltaKinds,
      })),
    ).toEqual([
      { contentChars: 0, deltaKinds: { empty: 70 } },
      { contentChars: 13, deltaKinds: { empty: 3, content: 2 } },
    ])
    const generations = exporter
      .getFinishedSpans()
      .filter((span) => span.name.startsWith("generation #"))
    expect(
      generations.map((span) => ({
        chars: span.attributes["workspace_chat.generation.content_chars"],
        kinds: span.attributes["workspace_chat.generation.delta_kinds"],
      })),
    ).toEqual([
      { chars: 0, kinds: "empty:70" },
      { chars: 13, kinds: "empty:3,content:2" },
    ])
  })

  describe("time to the first model call", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("measures from the send to the agent's first model request", () => {
      beginWorkspaceChatTurn("conv_first_call", "run_first_call")
      vi.advanceTimersByTime(4_200)
      const span = beginWorkspaceChatProxyGeneration("run_first_call")
      vi.advanceTimersByTime(900)
      recordWorkspaceChatProxyGeneration("run_first_call", {
        span,
        ttfbMs: 900,
        durationMs: 900,
        finishReason: "tool_calls",
        tools: ["read"],
      })
      vi.advanceTimersByTime(300)
      beginWorkspaceChatProxyGeneration("run_first_call")
      const summary = finishWorkspaceChatTurn("run_first_call")
      expect(summary?.firstCallMs).toBe(4_200)
      const root = exporter
        .getFinishedSpans()
        .find((span) => span.name === "workspace-chat.turn")
      expect(root?.attributes["workspace_chat.first_call_ms"]).toBe(4_200)
    })

    it("records no first call for a turn that sent no model request", () => {
      beginWorkspaceChatTurn("conv_no_call", "run_no_call")
      vi.advanceTimersByTime(30_000)
      const summary = finishWorkspaceChatTurn("run_no_call", {
        error: "sandbox start failed",
      })
      expect(summary?.firstCallMs).toBeNull()
      const root = exporter
        .getFinishedSpans()
        .find((span) => span.name === "workspace-chat.turn")
      expect(root?.attributes["workspace_chat.first_call_ms"]).toBeUndefined()
    })
  })

  it("keeps overlapping conversation turns on separate run ids", () => {
    beginWorkspaceChatTurn("conv_overlap", "run_a")
    beginWorkspaceChatTurn("conv_overlap", "run_b")
    recordWorkspaceChatProxyGeneration("run_a", {
      span: beginWorkspaceChatProxyGeneration("run_a"),
      ttfbMs: 10,
      durationMs: 20,
      finishReason: "stop",
      tools: [],
      text: "response-from-run-a",
    })
    recordWorkspaceChatProxyGeneration("run_b", {
      span: beginWorkspaceChatProxyGeneration("run_b"),
      ttfbMs: 11,
      durationMs: 21,
      finishReason: "stop",
      tools: [],
      text: "response-from-run-b",
    })
    const first = finishWorkspaceChatTurn("run_a")
    const second = finishWorkspaceChatTurn("run_b")
    expect(first?.generations.map((item) => item.text)).toEqual([
      "response-from-run-a",
    ])
    expect(second?.generations.map((item) => item.text)).toEqual([
      "response-from-run-b",
    ])
    expect(finishWorkspaceChatTurn("run_a")).toBeNull()
  })

  it("gives a failed turn error status and a finished turn none", () => {
    beginWorkspaceChatTurn("conv_status", "run_failed")
    finishWorkspaceChatTurn("run_failed", { error: "sandbox start failed" })
    beginWorkspaceChatTurn("conv_status", "run_ok")
    finishWorkspaceChatTurn("run_ok")
    const statuses = exporter
      .getFinishedSpans()
      .map((span) => [
        span.attributes["workspace_chat.turn_id"],
        span.status.code,
      ])
    expect(statuses).toEqual([
      ["run_failed", SpanStatusCode.ERROR],
      ["run_ok", SpanStatusCode.UNSET],
    ])
  })

  it("keeps the newest whole messages and valid JSON when the prompt is too long", () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({
      role: "user",
      content: `message ${index} ${"x".repeat(1024)}`,
    }))
    beginWorkspaceChatTurn("conv_long", "run_long")
    const span = beginWorkspaceChatProxyGeneration("run_long", { messages })
    recordWorkspaceChatProxyGeneration("run_long", {
      span,
      ttfbMs: 1,
      durationMs: 1,
      finishReason: "stop",
      tools: [],
      text: `answer ${"y".repeat(100 * 1024)} end`,
    })
    finishWorkspaceChatTurn("run_long")
    const generation = exporter
      .getFinishedSpans()
      .find(
        (span) =>
          span.attributes["workspace_chat.turn_id"] === "run_long" &&
          span.name.startsWith("generation"),
      )
    const input = String(generation?.attributes["gen_ai.input.messages"])
    const output = String(generation?.attributes["gen_ai.output.messages"])
    expect(input.length).toBeLessThanOrEqual(64 * 1024)
    expect(output.length).toBeLessThanOrEqual(64 * 1024)
    const kept = JSON.parse(input) as typeof messages
    expect(kept.at(-1)).toEqual(messages.at(-1))
    expect(kept[0]).not.toEqual(messages[0])
    expect(messages.slice(-kept.length)).toEqual(kept)
    expect(JSON.parse(output)[0].role).toBe("assistant")
  })

  it("marks the TanStack turn summary and iteration as summary spans", async () => {
    class OneAnswer extends BaseTextAdapter<string, never, [], never> {
      readonly name = "one-answer"
      constructor() {
        super({}, "scripted/model")
      }
      async *chatStream(options: { runId?: string; threadId?: string }) {
        const run = { runId: options.runId, threadId: options.threadId }
        const timestamp = Date.now()
        yield { type: "RUN_STARTED", ...run, timestamp } as never
        yield {
          type: "RUN_FINISHED",
          ...run,
          finishReason: "stop",
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
          timestamp,
        } as never
      }
      async structuredOutput(): Promise<never> {
        throw new Error("Not used")
      }
    }
    for await (const _ of chat({
      adapter: new OneAnswer(),
      threadId: "thread",
      runId: "run_summary",
      messages: [{ role: "user", content: "hi" }],
      middleware: [workspaceChatOtelMiddleware()],
    }) as AsyncIterable<unknown>) {
      /* drain */
    }
    const tanstack = exporter
      .getFinishedSpans()
      .filter((span) => span.name.startsWith("chat scripted/model"))
    expect(tanstack.length).toBeGreaterThanOrEqual(2)
    for (const span of tanstack)
      expect(span.attributes["ctxpipe.gen_ai.summary"], span.name).toBe(true)
  })
})

it.each([
  { reasoningEffort: "low", recorded: "low" },
  { reasoningEffort: "private text", recorded: undefined },
])(
  "records only a known reasoning effort ($reasoningEffort)",
  ({ reasoningEffort, recorded }) => {
    beginWorkspaceChatProxyGeneration("run_elsewhere", {
      reasoningEffort,
    }).end()
    expect(
      exporter.getFinishedSpans().at(-1)?.attributes[
        "gen_ai.request.reasoning_effort"
      ],
    ).toBe(recorded)
  },
)
