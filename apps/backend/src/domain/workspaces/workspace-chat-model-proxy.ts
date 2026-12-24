import type { Span } from "@opentelemetry/api"

import { gatewayCost } from "../../observability/gatewayCost.js"
import { log } from "../../observability/logger.js"
import { recordWorkspaceChatProxyGeneration } from "./workspace-chat-otel.js"

/** Use the sandbox callback host when there is one, otherwise provider-local defaults. */
export function workspaceChatModelProxyAdvertisedHost(
  isolation: string,
  callbackHost?: string,
): string {
  if (callbackHost) return callbackHost
  return isolation === "docker" ? "host.docker.internal" : "127.0.0.1"
}

export function workspaceChatCompletionsBaseUrl(input: {
  isolation: string
  orgSlug: string
  port: number
  callbackHost?: string
}): string {
  const host = workspaceChatModelProxyAdvertisedHost(
    input.isolation,
    input.callbackHost,
  )
  return `http://${host}:${input.port}${workspaceChatCompletionsPath(input.orgSlug)}`
}

/** The path of the org's OpenAI-compatible model proxy on the API. */
export function workspaceChatCompletionsPath(orgSlug: string): string {
  return `/${orgSlug}/api/v1/workspace-chat/openai/v1`
}

/** Token counts and cost from an OpenAI-compatible `usage` object. */
export type WorkspaceChatCompletionUsage = {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  /** USD, when the gateway reports it (OpenRouter does). */
  cost?: number
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function completionUsage(value: unknown): WorkspaceChatCompletionUsage | null {
  if (!value || typeof value !== "object") return null
  const usage = value as Record<string, unknown>
  const details =
    usage.prompt_tokens_details &&
    typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : {}
  return {
    inputTokens: numberOrUndefined(usage.prompt_tokens),
    outputTokens: numberOrUndefined(usage.completion_tokens),
    cachedInputTokens: numberOrUndefined(details.cached_tokens),
    cost: gatewayCost(usage),
  }
}

const USAGE_WINDOW_CHARS = 16_384

/**
 * Reads only the `usage` of a JSON answer. It keeps the start and the end of
 * the answer, not the part between them: an embeddings answer can hold many
 * megabytes of vectors, and `usage` comes before or after them.
 */
export function observeCompletionUsage(): {
  push: (chunk: Uint8Array) => void
  end: () => void
  usage: WorkspaceChatCompletionUsage | null
} {
  const decoder = new TextDecoder()
  let text = ""
  let usage: WorkspaceChatCompletionUsage | null = null
  return {
    get usage() {
      return usage
    },
    push(chunk) {
      text += decoder.decode(chunk, { stream: true })
      if (text.length > 2 * USAGE_WINDOW_CHARS)
        text = `${text.slice(0, USAGE_WINDOW_CHARS)}\n${text.slice(-USAGE_WINDOW_CHARS)}`
    },
    end() {
      // In a string of the answer the quotes are escaped, so this is a key.
      const key = '"usage":'
      const at = text.lastIndexOf(key)
      if (at < 0) return
      const start = at + key.length
      // The object ends at the first brace that makes it valid JSON.
      for (
        let close = text.indexOf("}", start);
        close >= 0 && !usage;
        close = text.indexOf("}", close + 1)
      ) {
        try {
          usage = completionUsage(JSON.parse(text.slice(start, close + 1)))
        } catch {
          /* a brace of a nested object */
        }
      }
    },
  }
}

export function observeWorkspaceChatCompletionStream(): {
  push: (chunk: Uint8Array) => void
  /** Read the last line, which has no newline in a plain JSON response. */
  end: () => void
  finishReason: string | null
  tools: string[]
  text: string
  /**
   * The number of deltas of each kind: `content`, `reasoning`, `tool_calls`,
   * or `empty` (no field with a value, for example a hidden reasoning token).
   */
  deltaKinds: Record<string, number>
  responseModel: string | null
  usage: WorkspaceChatCompletionUsage | null
} {
  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  const deltaKinds: Record<string, number> = {}
  const tools = new Set<string>()
  let finishReason: string | null = null
  let responseModel: string | null = null
  let usage: WorkspaceChatCompletionUsage | null = null
  return {
    get finishReason() {
      return finishReason
    },
    get responseModel() {
      return responseModel
    },
    get usage() {
      return usage
    },
    get tools() {
      return [...tools]
    },
    get text() {
      return text
    },
    get deltaKinds() {
      return { ...deltaKinds }
    },
    push(chunk) {
      // Only the new part is split: a long line comes in many chunks.
      const [first = "", ...rest] = decoder
        .decode(chunk, { stream: true })
        .split("\n")
      buffer += first
      for (const line of rest) {
        noteLine(buffer)
        buffer = line
      }
    },
    end() {
      buffer += decoder.decode()
      noteLine(buffer)
      buffer = ""
    },
  }

  function noteLine(line: string): void {
    const payload = line.startsWith("data:")
      ? line.slice(5).trim()
      : line.trim()
    if (!payload || payload === "[DONE]") return
    try {
      noteCompletionJson(JSON.parse(payload) as Record<string, unknown>)
    } catch {
      /* ignore partial SSE */
    }
  }

  function noteCompletionJson(json: Record<string, unknown>): void {
    if (typeof json.model === "string" && json.model) responseModel = json.model
    usage = completionUsage(json.usage) ?? usage
    const choices = Array.isArray(json.choices) ? json.choices : []
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue
      const record = choice as Record<string, unknown>
      if (typeof record.finish_reason === "string") {
        finishReason = record.finish_reason
      }
      const delta =
        record.delta && typeof record.delta === "object"
          ? (record.delta as Record<string, unknown>)
          : record.message && typeof record.message === "object"
            ? (record.message as Record<string, unknown>)
            : null
      if (typeof delta?.content === "string") text += delta.content
      if (record.delta && typeof record.delta === "object") {
        const kinds = deltaKindsOf(record.delta as Record<string, unknown>)
        for (const kind of kinds.length > 0 ? kinds : ["empty"])
          deltaKinds[kind] = (deltaKinds[kind] ?? 0) + 1
      }
      const calls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : []
      for (const call of calls) {
        if (!call || typeof call !== "object") continue
        const fn = (call as { function?: { name?: unknown } }).function
        if (typeof fn?.name === "string" && fn.name.trim()) tools.add(fn.name)
      }
    }
  }
}

function deltaKindsOf(delta: Record<string, unknown>): string[] {
  const kinds: string[] = []
  if (typeof delta.content === "string" && delta.content) kinds.push("content")
  if (
    (typeof delta.reasoning === "string" && delta.reasoning) ||
    (typeof delta.reasoning_content === "string" && delta.reasoning_content)
  )
    kinds.push("reasoning")
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
    kinds.push("tool_calls")
  return kinds
}

export function recordWorkspaceChatProxyCompletion(
  /** The turn and its open span; an ingest step has none. */
  turn: { id: string; orgId: string; span: Span } | undefined,
  input: {
    ttfbMs: number
    durationMs: number
    finishReason: string | null
    tools: string[]
    text?: string
    deltaKinds?: Record<string, number>
    status: number
    model?: string
    responseModel?: string | null
    usage?: WorkspaceChatCompletionUsage | null
  },
): void {
  log.info({
    step: "workspace-chat-model-proxy",
    path: "/v1/chat/completions",
    status: input.status,
    durationMs: input.durationMs,
    ttfbMs: input.ttfbMs,
    finishReason: input.finishReason,
    tools: input.tools,
    // The length of the answer text and the kinds of its deltas, never the
    // text (CTX-1786).
    contentChars: input.text?.length ?? 0,
    deltaKinds: input.deltaKinds,
    model: input.model,
    message: `workspace chat generation ttfbMs=${input.ttfbMs} durationMs=${input.durationMs} finishReason=${input.finishReason ?? "-"} tools=${input.tools.join(",") || "-"} contentChars=${input.text?.length ?? 0}`,
  })
  if (!turn) return
  recordWorkspaceChatProxyGeneration(turn.id, {
    span: turn.span,
    orgId: turn.orgId,
    ttfbMs: input.ttfbMs,
    durationMs: input.durationMs,
    finishReason: input.finishReason,
    tools: input.tools,
    ...(input.text?.trim() ? { text: input.text } : {}),
    deltaKinds: input.deltaKinds,
    responseModel: input.responseModel ?? undefined,
    usage: input.usage ?? undefined,
  })
}
