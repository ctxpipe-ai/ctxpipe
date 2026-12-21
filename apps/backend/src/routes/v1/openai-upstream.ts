import { fromNodeProviderChain } from "@aws-sdk/credential-providers"
import type { OpenAPIHono } from "@hono/zod-openapi"
import { Sha256 } from "@smithy/core/checksum"
import { SignatureV4 } from "@smithy/signature-v4"

import { modelProviderUrl } from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import type { AppEnv } from "../../app/env.js"
import { observeWorkspaceChatCompletionStream } from "../../domain/workspaces/workspace-chat-model-proxy.js"
import {
  TransientHttpError,
  withTransientHttpRetry,
} from "../../lib/withTransientHttpRetry.js"
import { getLogger, log } from "../../observability/logger.js"
import {
  isOpenRouterCall,
  proxiedBody,
} from "../../retrieval/services/openRouterProvider.js"

type OpenAiProxyContext = Parameters<
  Parameters<OpenAPIHono<AppEnv>["openapi"]>[1]
>[0]

export function hasUpstreamAuth(env: AppEnv["Variables"]["env"]): boolean {
  if (env.MODEL_PROVIDER_API_KEY?.trim()) return true
  return env.MODEL_PROVIDER === "bedrock"
}

export function upstreamAuthUnavailableMessage(
  env: AppEnv["Variables"]["env"],
): string {
  if (env.MODEL_PROVIDER === "bedrock") {
    return "ctxpipe memory proxy is not configured on this server. Ask your operator to set MODEL_PROVIDER=bedrock and grant the runtime IAM permissions to invoke Bedrock models (for example an ECS task role with bedrock:InvokeModel)."
  }
  return "ctxpipe memory proxy is not configured on this server. Ask your operator to set MODEL_PROVIDER, MODEL_PROVIDER_URL and MODEL_PROVIDER_API_KEY (or MODEL_PROVIDER=bedrock with IAM for Amazon Bedrock)."
}

export function unavailableResponse(reason: string, message: string) {
  return {
    status: "enhanced-memory-unavailable" as const,
    reason,
    message,
  }
}

/**
 * The AWS credentials of the backend (on ECS, the task role). One provider
 * for all calls: it keeps the credentials until they expire, so a call does
 * not fetch them again from the container endpoint.
 */
const awsCredentials = fromNodeProviderChain()

/**
 * The SigV4 headers of a call to Bedrock, signed with the AWS credentials of
 * the backend. No credential goes to a sandbox: the sandbox calls only this
 * proxy. Null when the backend has no credentials.
 */
async function bedrockSignedHeaders(
  target: string,
  body: string,
  region: string,
): Promise<Record<string, string> | null> {
  const url = new URL(target)
  const signer = new SignatureV4({
    service: "bedrock",
    region,
    credentials: awsCredentials,
    sha256: Sha256,
  })
  try {
    const signed = await signer.sign({
      method: "POST",
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      headers: { host: url.hostname, "content-type": "application/json" },
      body,
    })
    // `fetch` sets the host header itself.
    const { host: _host, ...headers } = signed.headers
    return headers
  } catch (error) {
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: "bedrock-sign", target },
    )
    return null
  }
}

async function fetchOpenAiCompatibleUpstream(input: {
  env: AppEnv["Variables"]["env"]
  path: string
  body: unknown
  origin?: string
  bedrockRegion?: string
}): Promise<
  | { ok: true; upstream: Response; target: string; startedAt: number }
  | { ok: false; reason: "no-upstream-key" | "no-upstream-url" | "unreachable" }
> {
  const apiKey = input.env.MODEL_PROVIDER_API_KEY?.trim()
  if (!apiKey && !input.bedrockRegion)
    return { ok: false, reason: "no-upstream-key" }
  // Only `openrouter` has a default URL. Settings with no MODEL_PROVIDER, or
  // `openai-like` with no URL, have no upstream (CTX-2079).
  const configuredOrigin =
    input.origin?.trim() ||
    modelProviderUrl(input.env.MODEL_PROVIDER, input.env.MODEL_PROVIDER_URL)
  if (!configuredOrigin) return { ok: false, reason: "no-upstream-url" }
  const upstreamOrigin = configuredOrigin.replace(/\/+$/, "")
  const cleanOrigin = upstreamOrigin.replace(/\/v1$/, "")
  const target = `${cleanOrigin}${input.path}`
  // The provider block goes over the provider fields of the client
  // (ADR-070): a client cannot turn off ZDR or leave the allowlist.
  const body = JSON.stringify(
    proxiedBody(input.env.MODEL_PROVIDER, upstreamOrigin, input.body),
  )
  const headers = input.bedrockRegion
    ? await bedrockSignedHeaders(target, body, input.bedrockRegion)
    : { "content-type": "application/json", authorization: `Bearer ${apiKey}` }
  if (!headers) return { ok: false, reason: "no-upstream-key" }
  const startedAt = Date.now()
  try {
    const upstream = await fetch(target, { method: "POST", headers, body })
    return { ok: true, upstream, target, startedAt }
  } catch {
    return { ok: false, reason: "unreachable" }
  }
}

/**
 * The body of a streamed call that asks for the usage, with the cost, in a
 * last chunk. A client value that is not an object is left out.
 */
export function withStreamUsage<T extends Record<string, unknown>>(body: T): T {
  if (body.stream !== true) return body
  const options = body.stream_options
  return {
    ...body,
    stream_options: {
      ...(options && typeof options === "object" && !Array.isArray(options)
        ? options
        : {}),
      include_usage: true,
    },
  }
}

/**
 * How long the proxy reads on, for the usage, after the client of a call
 * went away. A gateway with a record of each generation needs no reading.
 */
const READ_ON_MS = 60_000

/** The id of the record that OpenRouter keeps of a generation. */
function generationRecordId(
  env: AppEnv["Variables"]["env"],
  target: string,
  upstream: Response,
): string | null {
  return isOpenRouterCall(env.MODEL_PROVIDER, target)
    ? upstream.headers.get("x-generation-id")
    : null
}

/**
 * The usage of a generation whose stream stopped before its last chunk, as
 * an SSE chunk for the observer. OpenRouter keeps a record of each
 * generation with its cost, also of a cancelled one. The record can come
 * some seconds later, so this tries for about 15 s. Undefined when there is
 * no record.
 */
async function interruptedUsage(
  env: AppEnv["Variables"]["env"],
  target: string,
  path: string,
  id: string,
): Promise<Uint8Array | undefined> {
  const url = `${target.slice(0, -path.length)}/v1/generation?id=${encodeURIComponent(id)}`
  try {
    const { data } = await withTransientHttpRetry(
      async () => {
        const response = await fetch(url, {
          headers: {
            authorization: `Bearer ${env.MODEL_PROVIDER_API_KEY?.trim()}`,
          },
          signal: AbortSignal.timeout(5_000),
        })
        if (!response.ok)
          throw new TransientHttpError("no generation record", response.status)
        return (await response.json()) as {
          data: {
            total_cost: number
            is_byok: boolean
            upstream_inference_cost: number | null
            native_tokens_prompt: number | null
            native_tokens_completion: number | null
          }
        }
      },
      { retries: 4, baseDelayMs: 1_000 },
    )
    const usage = {
      prompt_tokens: data.native_tokens_prompt,
      completion_tokens: data.native_tokens_completion,
      cost: data.total_cost,
      is_byok: data.is_byok,
      cost_details: { upstream_inference_cost: data.upstream_inference_cost },
    }
    // The first line break ends a line that the stream cut.
    return new TextEncoder().encode(
      `\ndata: ${JSON.stringify({ choices: [], usage })}\n\n`,
    )
  } catch (error) {
    log.warn({
      step: "openai-proxy.interrupted-cost",
      message: "No cost for an interrupted model call",
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

export async function forwardToUpstream(
  c: OpenAiProxyContext,
  path: string,
  body: unknown,
  options?: {
    conversationId?: string
    step?: string
    origin?: string
    /** Sign the call with SigV4 for Bedrock in this region (no API key). */
    bedrockRegion?: string
    observe?: (chunk: Uint8Array) => void
    onObservedComplete?: (status: number) => void | Promise<void>
    /**
     * Turns on the retry of a lost generation: a streamed generation that
     * ends with `stop` and no output (no text, no reasoning, and no tool
     * call) is asked for again, up to three calls in all.
     * This gets the bytes of each lost generation. The last call streams as
     * it comes.
     */
    onLostGeneration?: (bytes: Uint8Array) => void | Promise<void>
  },
) {
  const env = c.var.env
  const signal = c.req.raw.signal
  // A model provider can lose a generation (CTX-1866): three calls in all.
  const attempts = options?.onLostGeneration ? 3 : 1
  let fetched: Awaited<ReturnType<typeof fetchOpenAiCompatibleUpstream>>
  for (let attempt = 1; ; attempt++) {
    fetched = await fetchOpenAiCompatibleUpstream({
      env,
      path,
      body,
      origin: options?.origin,
      bedrockRegion: options?.bedrockRegion,
    })
    if (!fetched.ok || attempt >= attempts) break
    const held = await untilFirstOutput(
      fetched.upstream,
      signal,
      generationRecordId(env, fetched.target, fetched.upstream)
        ? 0
        : READ_ON_MS,
    )
    // A client that went away gets no new call.
    if (!held.lost || signal.aborted) {
      fetched = { ...fetched, upstream: held.response }
      break
    }
    getLogger().warn("upstream generation with no output", {
      step: options?.step ?? "openai-proxy",
      target: fetched.target,
      attempt,
      attempts,
      orgId: c.get("orgId"),
      conversationId: options?.conversationId,
    })
    await options?.onLostGeneration?.(held.bytes)
  }
  if (!fetched.ok) {
    if (fetched.reason !== "unreachable") {
      void options?.onObservedComplete?.(503)
      return c.json(
        unavailableResponse(
          fetched.reason,
          upstreamAuthUnavailableMessage(env),
        ),
        503,
      )
    }
    getLogger().error(new Error("upstream unreachable"), {
      step: options?.step ?? "openai-proxy",
      path,
      orgId: c.get("orgId"),
      conversationId: options?.conversationId,
    })
    void options?.onObservedComplete?.(502)
    return c.json({ error: "upstream unreachable" }, 502)
  }
  const { upstream, target, startedAt } = fetched
  getLogger().info("request completed", {
    step: options?.step ?? "openai-proxy",
    target,
    status: upstream.status,
    latencyMs: Date.now() - startedAt,
    orgId: c.get("orgId"),
    conversationId: options?.conversationId,
    userId: c.get("user")?.id,
  })
  const headers = new Headers()
  const contentType = upstream.headers.get("content-type")
  if (contentType) headers.set("content-type", contentType)
  const status = upstream.status as 200 | 400 | 401 | 404 | 429 | 503
  const recordId = generationRecordId(env, target, upstream)
  return c.body(
    observedBody(
      upstream,
      options,
      c.req.raw.signal,
      recordId
        ? () => interruptedUsage(env, target, path, recordId)
        : undefined,
    ),
    status,
    Object.fromEntries(headers),
  )
}

/**
 * Reads a streamed generation up to its first delta with output (text,
 * reasoning, or a tool call), and gives the response with those bytes in
 * front. A generation that ends with `stop` before any output is `lost`:
 * gpt-oss on Bedrock can announce a tool call in its hidden reasoning, and
 * Bedrock then sends neither the call nor text (CTX-1866). Until the first
 * output, a client gets only empty deltas, so holding them back changes
 * nothing it shows. Any other response is given as it is. A client abort
 * cancels the read after `readOnMs`; a read failure fails the given body.
 */
async function untilFirstOutput(
  response: Response,
  signal: AbortSignal,
  readOnMs: number,
): Promise<{ lost: boolean; response: Response; bytes: Uint8Array }> {
  const isStream = response.headers
    .get("content-type")
    ?.includes("text/event-stream")
  if (response.status !== 200 || !isStream || !response.body)
    return { lost: false, response, bytes: new Uint8Array(0) }
  const reader = response.body.getReader()
  let timer: NodeJS.Timeout | undefined
  const cancel = () => {
    timer = setTimeout(
      () => void reader.cancel(signal.reason).catch(() => {}),
      readOnMs,
    )
  }
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  const observer = observeWorkspaceChatCompletionStream()
  const held: Uint8Array[] = []
  const hasOutput = () => {
    const kinds = observer.deltaKinds
    return Boolean(kinds.content || kinds.reasoning || kinds.tool_calls)
  }
  let done = false
  let failure: unknown
  try {
    while (!hasOutput()) {
      const read = await reader.read()
      if (read.done) {
        done = true
        break
      }
      held.push(read.value)
      observer.push(read.value)
    }
  } catch (error) {
    failure = error
  } finally {
    signal.removeEventListener("abort", cancel)
    clearTimeout(timer)
  }
  const bytes = Buffer.concat(held)
  if (done) observer.end()
  const lost = done && !hasOutput() && observer.finishReason === "stop"
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length) controller.enqueue(bytes)
      if (failure !== undefined) controller.error(failure)
      else if (done) controller.close()
    },
    async pull(controller) {
      const read = await reader.read()
      if (read.done) controller.close()
      else controller.enqueue(read.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return {
    lost,
    bytes,
    response: new Response(body, {
      status: response.status,
      headers: response.headers,
    }),
  }
}

type CompletionObserver = {
  observe?: (chunk: Uint8Array) => void
  /**
   * A returned promise holds back the end of a complete body until it
   * settles, so that a write of the call's cost ends before the caller sees
   * the end of the answer.
   */
  onObservedComplete?: (status: number) => void | Promise<void>
}

/**
 * Close the observation on EOF, upstream failure, or client cancellation. The
 * usage of a stream that did not end comes from `lateUsage`. Without that, the
 * proxy reads the stream on for `READ_ON_MS`, so that a client cannot hide
 * the cost of a call with a cancel. The client does not wait for either.
 */
function observedBody(
  response: Response,
  observer?: CompletionObserver,
  signal?: AbortSignal,
  lateUsage?: () => Promise<Uint8Array | undefined>,
): ReadableStream<Uint8Array> {
  if (!observer?.observe || !response.body) {
    void observer?.onObservedComplete?.(response.status)
    // No upstream body sends an empty body.
    return (
      response.body ??
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      })
    )
  }
  const reader = response.body.getReader()
  let ended = false
  const finish = async (status: number) => {
    if (ended) return
    ended = true
    signal?.removeEventListener("abort", abort)
    await observer.onObservedComplete?.(status)
  }
  const interrupt = async (status: number) => {
    if (ended) return
    ended = true
    signal?.removeEventListener("abort", abort)
    if (lateUsage) {
      void reader.cancel().catch(() => {})
      const usage = await lateUsage()
      if (usage) observer.observe?.(usage)
    } else await readOn()
    await observer.onObservedComplete?.(status)
  }
  const readOn = async () => {
    const timer = setTimeout(
      () => void reader.cancel().catch(() => {}),
      READ_ON_MS,
    )
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        observer.observe?.(value)
      }
    } catch {
      /* the upstream failed: there is no usage to read */
    } finally {
      clearTimeout(timer)
    }
  }
  const abort = () => void interrupt(499)
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  const endMarker = sseEndMarker()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // A pull that enqueues nothing can stall the stream: read on until
        // there are bytes to give or the body ends.
        for (;;) {
          const { value, done } = await reader.read()
          if (done) {
            await finish(response.status)
            const end = endMarker.rest()
            if (end.length) controller.enqueue(end)
            controller.close()
            return
          }
          observer.observe?.(value)
          const ready = endMarker.take(value)
          if (ready.length) {
            controller.enqueue(ready)
            return
          }
        }
      } catch (error) {
        void interrupt(502)
        controller.error(error)
      }
    },
    cancel: abort,
  })
}

/**
 * Hold back the SSE end marker (`data: [DONE]` at the start of a line) and
 * all bytes after it until the body ends. A client can stop at the marker, so
 * it must not get it before `onObservedComplete` settles (CTX-1522). `take`
 * gives the bytes of a chunk that can go now; it also holds a chunk end that
 * can be the start of a marker that the next chunk completes. `rest` gives
 * what it held.
 */
function sseEndMarker() {
  const marker = new TextEncoder().encode("data: [DONE]")
  const newline = 10
  let held = new Uint8Array(0)
  // The last byte that went to the client; the body start is a line start.
  let sent = newline
  let seen = false
  const startsMarkerAt = (bytes: Uint8Array, at: number) => {
    if ((at === 0 ? sent : bytes[at - 1]) !== newline) return false
    for (let i = 0; i < marker.length && at + i < bytes.length; i++)
      if (bytes[at + i] !== marker[i]) return false
    return true
  }
  return {
    take(chunk: Uint8Array): Uint8Array {
      const bytes = new Uint8Array(held.length + chunk.length)
      bytes.set(held)
      bytes.set(chunk, held.length)
      if (seen) {
        held = bytes
        return new Uint8Array(0)
      }
      // The first line start where the marker starts, completely or as a
      // part that runs to the chunk end.
      let at = 0
      while (at < bytes.length && !startsMarkerAt(bytes, at)) at++
      if (at + marker.length <= bytes.length) seen = true
      held = bytes.subarray(at)
      if (at > 0) sent = bytes[at - 1] ?? sent
      return bytes.subarray(0, at)
    },
    rest: () => held,
  }
}

export async function handleNativeBedrockResponse(
  c: OpenAiProxyContext,
  responsePromise: Promise<Response>,
) {
  const started = Date.now()
  try {
    const response = await responsePromise
    const latencyMs = Date.now() - started
    getLogger().info("request completed", {
      step: "openai-proxy",
      provider: "bedrock-native",
      status: response.status,
      latencyMs,
      orgId: c.get("orgId"),
      userId: c.get("user")?.id,
    })

    const headers = new Headers()
    const contentType = response.headers.get("content-type")
    if (contentType) headers.set("content-type", contentType)

    if (response.status >= 400) {
      const errorBody = await response.json().catch(() => ({
        error: "bedrock request failed",
      }))
      return c.json(errorBody, response.status as 400 | 401 | 404 | 429 | 503)
    }

    if (contentType?.includes("text/event-stream")) {
      return new Response(response.body, { status: 200, headers })
    }

    const json = await response.json()
    return c.json(json, 200)
  } catch (err) {
    getLogger().error(err instanceof Error ? err : new Error(String(err)), {
      step: "openai-proxy",
      provider: "bedrock-native",
      orgId: c.get("orgId"),
      userId: c.get("user")?.id,
    })
    return c.json({ error: "bedrock request failed" }, 502)
  }
}
