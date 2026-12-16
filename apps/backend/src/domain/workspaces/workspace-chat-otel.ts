import {
  type Context,
  context,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api"
import { otelMiddleware } from "@tanstack/ai/middlewares/otel"

import {
  contextWithAttributionBag,
  readAttribution,
  sanitizeAttribution,
} from "../../observability/attribution.js"
import { llmContent } from "../../observability/llm-spans.js"
import { log } from "../../observability/logger.js"
import { isReasoningEffort } from "../../retrieval/services/modelParams.js"
import type { WorkspaceChatCompletionUsage } from "./workspace-chat-model-proxy.js"

type WorkspaceChatGenerationRecord = {
  index: number
  ttfbMs: number
  durationMs: number
  finishReason: string | null
  tools: string[]
  text?: string
  /** The length of the answer text; the turn log keeps no text. */
  contentChars: number
  deltaKinds: Record<string, number>
}

type WorkspaceChatToolRecord = {
  name: string
  durationMs: number
  generationIndex: number
}

type WorkspaceChatTurnState = {
  conversationId: string
  turnId: string
  /** The organization of the turn. The client picks the turn id. */
  orgId: string | undefined
  startedAt: number
  /** When the agent sent its first model request through the proxy. */
  firstModelCallAt: number | null
  firstShownTokenAt: number | null
  generations: WorkspaceChatGenerationRecord[]
  tools: WorkspaceChatToolRecord[]
  pendingTools: string[]
  pendingToolSpans: Span[]
  pendingToolsStartedAt: number | null
  rootSpan: Span
  /** The turn's attribution and root span: the parent of each child span. */
  context: Context
}

const turns = new Map<string, WorkspaceChatTurnState>()

/** The open turn of this organization in this process. */
function turnOf(
  turnId: string,
  orgId: string | undefined,
): WorkspaceChatTurnState | undefined {
  const state = turns.get(turnId)
  return state?.orgId === orgId ? state : undefined
}

const tracer = () => trace.getTracer("ctxpipe-workspace-chat")

/**
 * TanStack spans of a chat turn. Each model call is a `generation #N` span
 * with its own usage and cost. The TanStack turn summary and its iterations
 * also carry `gen_ai.*` usage, so `ctxpipe.gen_ai.summary` marks them: a
 * query that counts model calls, tokens, or cost leaves them out.
 */
export function workspaceChatOtelMiddleware() {
  return otelMiddleware({
    tracer: tracer(),
    attributeEnricher: (info): Record<string, boolean> =>
      info.kind === "chat" || info.kind === "iteration"
        ? { "ctxpipe.gen_ai.summary": true }
        : {},
  })
}

export function workspaceChatTurnId(input: {
  conversationId: string
  runId?: string
}): string {
  return input.runId ?? input.conversationId
}

/** Who runs the turn, for its attribution. */
type WorkspaceChatTurnOwner = {
  orgId?: string
  orgSlug?: string
  workspaceId?: string
  /** The person who sent the turn. */
  userId?: string
  /** The conversation source (`ui`, `mcp`, ...), on the turn root span. */
  source?: string | null
}

/**
 * Open the turn root span and return the one context of the turn. It holds
 * the attribution that is active now (user, request) plus the owner and the
 * conversation. Generation and tool spans start under it, also when a proxy
 * request is the active context.
 */
export function beginWorkspaceChatTurn(
  conversationId: string,
  turnId = conversationId,
  owner?: WorkspaceChatTurnOwner,
): Context {
  const previous = turns.get(turnId)
  previous?.rootSpan.end()
  const parent = context.active()
  const { context: bagContext, bag } = contextWithAttributionBag(parent)
  const active = readAttribution()
  // A caller with no auth attribution (the socket) is the user who sent it.
  const sender =
    owner?.userId && !active["ctxpipe.actor.type"]
      ? { "enduser.id": owner.userId, "ctxpipe.actor.type": "user" }
      : {}
  const attribution = {
    ...active,
    ...sanitizeAttribution({
      ...sender,
      "ctxpipe.org.id": owner?.orgId,
      "ctxpipe.org.slug": owner?.orgSlug,
      "ctxpipe.workspace.id": owner?.workspaceId,
      "ctxpipe.conversation.id": conversationId,
    }),
  }
  for (const [key, value] of Object.entries(attribution)) bag.set(key, value)
  const rootSpan = tracer().startSpan(
    "workspace-chat.turn",
    {
      attributes: {
        ...attribution,
        "workspace_chat.conversation_id": conversationId,
        "workspace_chat.turn_id": turnId,
        ...(owner?.source ? { "workspace_chat.source": owner.source } : {}),
      },
    },
    bagContext,
  )
  const turnContext = trace.setSpan(bagContext, rootSpan)
  turns.set(turnId, {
    conversationId,
    turnId,
    orgId: attribution["ctxpipe.org.id"],
    startedAt: Date.now(),
    firstModelCallAt: null,
    firstShownTokenAt: null,
    generations: [],
    tools: [],
    pendingTools: [],
    pendingToolSpans: [],
    pendingToolsStartedAt: null,
    rootSpan,
    context: turnContext,
  })
  return turnContext
}

/** Run each step of `stream` in the turn context, so its spans join the turn. */
export async function* iterateInWorkspaceChatTurn<T>(
  turnContext: Context,
  stream: AsyncIterable<T>,
): AsyncGenerator<T> {
  const iterator = stream[Symbol.asyncIterator]()
  try {
    while (true) {
      const next = await context.with(turnContext, () => iterator.next())
      if (next.done) return
      yield next.value
    }
  } finally {
    await context.with(turnContext, async () => {
      await iterator.return?.()
    })
  }
}

/** A child of the turn root, linked to the active span (the proxy request). */
function startTurnChildSpan(
  state: WorkspaceChatTurnState,
  name: string,
  attributes: Record<string, string | number>,
): Span {
  const caller = trace.getActiveSpan()?.spanContext()
  return tracer().startSpan(
    name,
    {
      attributes,
      ...(caller && caller.spanId !== state.rootSpan.spanContext().spanId
        ? { links: [{ context: caller }] }
        : {}),
    },
    state.context,
  )
}

export function markWorkspaceChatFirstShownToken(turnId: string): void {
  const state = turns.get(turnId)
  if (!state || state.firstShownTokenAt != null) return
  state.firstShownTokenAt = Date.now()
}

/**
 * Open the span of one model call of a turn, for
 * `recordWorkspaceChatProxyGeneration`. The turn can be open in another
 * process, or its id can be in use by another organization. The span then
 * starts under the proxy request, whose attribution comes from the verified
 * capability, so that the call keeps its usage and cost. Only the record of
 * the call ends the span: a second call or the end of the turn does not.
 */
export function beginWorkspaceChatProxyGeneration(
  turnId: string,
  request?: {
    orgId?: string
    model?: string
    messages?: unknown
    reasoningEffort?: unknown
  },
): Span {
  const attributes = {
    "gen_ai.operation.name": "chat",
    "workspace_chat.turn_id": turnId,
    ...(request?.model ? { "gen_ai.request.model": request.model } : {}),
    // The effort sent upstream: traces then show why an answer reasons long.
    // A sandbox can send any text here, so only a known effort is recorded.
    ...(isReasoningEffort(request?.reasoningEffort)
      ? {
          "gen_ai.request.reasoning_effort": request.reasoningEffort,
        }
      : {}),
    ...(request?.messages !== undefined
      ? { "gen_ai.input.messages": llmContent(request.messages) }
      : {}),
  }
  const state = turnOf(turnId, request?.orgId)
  if (!state) return tracer().startSpan("generation #0", { attributes })
  state.firstModelCallAt ??= Date.now()
  if (state.pendingToolsStartedAt && state.pendingTools.length > 0) {
    const durationMs = Math.max(0, Date.now() - state.pendingToolsStartedAt)
    for (const [index, name] of state.pendingTools.entries()) {
      state.tools.push({
        name,
        durationMs,
        generationIndex: Math.max(0, state.generations.length - 1),
      })
      const toolSpan = state.pendingToolSpans[index]
      if (toolSpan) {
        toolSpan.setAttribute("workspace_chat.tool.duration_ms", durationMs)
        toolSpan.end()
      }
    }
    state.pendingTools = []
    state.pendingToolSpans = []
    state.pendingToolsStartedAt = null
  }
  return startTurnChildSpan(state, `generation #${state.generations.length}`, {
    ...attributes,
    "workspace_chat.generation.index": state.generations.length,
  })
}

export function recordWorkspaceChatProxyGeneration(
  turnId: string,
  input: {
    /** The span of `beginWorkspaceChatProxyGeneration`. */
    span: Span
    orgId?: string
    ttfbMs: number
    durationMs: number
    finishReason: string | null
    tools: string[]
    text?: string
    deltaKinds?: Record<string, number>
    responseModel?: string
    usage?: WorkspaceChatCompletionUsage
  },
): void {
  const state = turnOf(turnId, input.orgId)
  const deltaKinds = input.deltaKinds ?? {}
  const generation: WorkspaceChatGenerationRecord = {
    index: state?.generations.length ?? 0,
    ttfbMs: input.ttfbMs,
    durationMs: input.durationMs,
    finishReason: input.finishReason,
    tools: input.tools,
    ...(input.text?.trim() ? { text: input.text } : {}),
    contentChars: input.text?.length ?? 0,
    deltaKinds,
  }
  input.span.setAttributes({
    "workspace_chat.generation.ttfb_ms": input.ttfbMs,
    "workspace_chat.generation.duration_ms": input.durationMs,
    "workspace_chat.generation.content_chars": generation.contentChars,
    "workspace_chat.generation.delta_kinds": Object.entries(deltaKinds)
      .map(([kind, count]) => `${kind}:${count}`)
      .join(","),
    ...(input.finishReason
      ? { "gen_ai.response.finish_reasons": input.finishReason }
      : {}),
    ...(input.responseModel
      ? { "gen_ai.response.model": input.responseModel }
      : {}),
    ...usageAttributes(input.usage),
    "gen_ai.output.messages": llmContent([
      {
        role: "assistant",
        content: input.text ?? "",
        ...(input.tools.length > 0 ? { tool_calls: input.tools } : {}),
      },
    ]),
  })
  input.span.end()
  if (!state) return
  state.generations.push(generation)
  if (input.tools.length > 0) {
    state.pendingTools = input.tools
    state.pendingToolsStartedAt = Date.now()
    state.pendingToolSpans = input.tools.map((name) =>
      startTurnChildSpan(state, `tool ${name}`, {
        "gen_ai.tool.name": name,
        "gen_ai.tool.type": "function",
        "workspace_chat.turn_id": turnId,
      }),
    )
  }
}

/** The usage and the cost of a model call, as span attributes. */
export function usageAttributes(
  usage: WorkspaceChatCompletionUsage | undefined,
): Record<string, number> {
  if (!usage) return {}
  const attributes: Record<string, number | undefined> = {
    "gen_ai.usage.input_tokens": usage.inputTokens,
    "gen_ai.usage.output_tokens": usage.outputTokens,
    "gen_ai.usage.cache_read.input_tokens": usage.cachedInputTokens,
    "gen_ai.usage.cost": usage.cost,
  }
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) => value !== undefined),
  ) as Record<string, number>
}

export function finishWorkspaceChatTurn(
  turnId: string,
  input?: { error?: string },
): {
  loops: number
  ttftMs: number | null
  firstCallMs: number | null
  generations: WorkspaceChatGenerationRecord[]
  tools: WorkspaceChatToolRecord[]
} | null {
  const state = turns.get(turnId)
  if (!state) return null
  turns.delete(turnId)
  const ttftMs =
    state.firstShownTokenAt == null
      ? null
      : state.firstShownTokenAt - state.startedAt
  // From the send to the agent's first model request: the sandbox start,
  // the clone, and the agent start (CTX-1322).
  const firstCallMs =
    state.firstModelCallAt == null
      ? null
      : state.firstModelCallAt - state.startedAt
  for (const span of state.pendingToolSpans) span.end()
  state.rootSpan.setAttributes({
    "tanstack.ai.iterations": state.generations.length,
    ...(ttftMs != null ? { "workspace_chat.ttft_ms": ttftMs } : {}),
    ...(firstCallMs != null
      ? { "workspace_chat.first_call_ms": firstCallMs }
      : {}),
    ...(input?.error ? { "error.type": input.error } : {}),
  })
  if (input?.error)
    state.rootSpan.setStatus({
      code: SpanStatusCode.ERROR,
      message: input.error,
    })
  state.rootSpan.end()
  const generationSummary = state.generations
    .map(
      (generation) =>
        `${generation.index}:ttfb=${generation.ttfbMs},ms=${generation.durationMs},reason=${generation.finishReason ?? "-"},tools=${generation.tools.join("+") || "-"},chars=${generation.contentChars}`,
    )
    .join(";")
  const toolSummary = state.tools
    .map((tool) => `${tool.name}:${tool.durationMs}@${tool.generationIndex}`)
    .join(";")
  // In the turn context, so the log line carries the turn trace id.
  context.with(state.context, () =>
    log.info({
      step: "workspace-chat-turn",
      conversationId: state.conversationId,
      turnId,
      loops: state.generations.length,
      ttftMs,
      firstCallMs,
      generations: state.generations.map(
        ({ text: _text, ...generation }) => generation,
      ),
      tools: state.tools,
      error: input?.error,
      message: `workspace chat turn loops=${state.generations.length} firstCallMs=${firstCallMs ?? "none"} ttftMs=${ttftMs ?? "none"} generations=${generationSummary || "-"} tools=${toolSummary || "-"}`,
    }),
  )
  return {
    loops: state.generations.length,
    ttftMs,
    firstCallMs,
    generations: state.generations,
    tools: state.tools,
  }
}
