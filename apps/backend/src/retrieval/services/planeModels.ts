// The model provider of the knowledge plane's text embeddings and image
// reading (ADR-068 decisions 5 to 7, amendment of CTX-1721). The calls go
// through the `embed()` and `chat()` activities of TanStack AI, with the
// adapter of the install's model provider:
// - `openrouter`: `MODEL_PROVIDER` `openrouter`, or `openai-like` with a URL
//   on openrouter.ai (hosted). The OpenAI-compatible adapters go to the
//   OpenRouter base URL, and each request carries the ZDR provider block.
// - `openai`: `openai-like` with another URL (OpenAI, or a compatible server).
// - `bedrock`: `MODEL_PROVIDER` `bedrock`, with SigV4 credentials of the
//   default AWS chain (an ECS task role).
// Azure has no route: the plane needs OpenRouter, OpenAI-compatible or
// Bedrock settings (`knowledgePlaneSettingsProblem`).
import type { AnyEmbeddingAdapter, AnyTextAdapter } from "@tanstack/ai"
import {
  BedrockEmbeddingAdapter,
  BedrockTextAdapter,
  bedrockEmbedding,
} from "@tanstack/ai-bedrock"
import {
  createOpenaiEmbedding,
  OpenAIChatCompletionsTextAdapter,
} from "@tanstack/ai-openai"

import { bedrockGeography } from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import { gatewayCost } from "../../observability/gatewayCost.js"
import { openRouterSettings } from "./modelProvider.js"
import { defaultVisionModels } from "./modelTierSpecs.js"
import { isOpenRouterCall, openRouterProvider } from "./openRouterProvider.js"
import { resolveBedrockRegion } from "./providers/bedrockRegion.js"

// The adapter types list only the model ids of their own vendor. OpenRouter,
// a compatible server and a Bedrock inference profile take others, so a
// model id of the settings goes in as the type of its adapter.
type BedrockEmbeddingModel = Parameters<typeof bedrockEmbedding>[0]
type OpenAIEmbeddingModel = Parameters<typeof createOpenaiEmbedding>[0]
type OpenAIChatModel = ConstructorParameters<
  typeof OpenAIChatCompletionsTextAdapter
>[1]
type BedrockChatModel = ConstructorParameters<typeof BedrockTextAdapter>[1]

/** Where the plane's embedding and image calls go. */
export type PlaneModelRoute =
  | { kind: "openrouter" | "openai"; baseUrl: string; apiKey: string }
  | { kind: "bedrock"; region: string }

/** The route of the backend model settings, or null when they have none. */
export function planeModelRoute(): PlaneModelRoute | null {
  const kind = process.env.MODEL_PROVIDER?.trim() || "openai-like"
  if (kind === "bedrock") {
    try {
      return { kind, region: resolveBedrockRegion(process.env) }
    } catch {
      return null
    }
  }
  const settings = openRouterSettings()
  if (!settings) return null
  return {
    kind: isOpenRouterCall(kind, process.env.MODEL_PROVIDER_URL)
      ? "openrouter"
      : "openai",
    baseUrl: settings.base,
    apiKey: settings.apiKey,
  }
}

/**
 * What each route changes in the embedding settings of OpenRouter
 * (`textEmbeddingConfig`, hosted). Each gives 1024 dimensions. A route
 * with another model is another vector space: the model is part of the
 * projection version (ADR-067), so the vectors of one route never mix with
 * those of another.
 * - OpenAI: text-embedding-3-large with its OpenAI id (ADR-068 decision 5).
 * - Bedrock: Titan Text Embeddings V2, the 1024-dimension text model that the
 *   Bedrock adapter of TanStack AI supports (it has no Cohere Embed v4; its
 *   Cohere v3 models batch, but they are other vector spaces, with a limit
 *   of 512 tokens for each text). Titan takes one text for each call, so
 *   each request holds one text, and the requests are paced (CTX-1777): the
 *   default quota of a new AWS account is 60 calls a minute.
 */
type EmbeddingOverrides = {
  model?: string
  maxBatchInputs?: number
  paced?: boolean
}

const EMBEDDING_OVERRIDES: Record<PlaneModelRoute["kind"], EmbeddingOverrides> =
  {
    openrouter: {},
    openai: { model: "text-embedding-3-large" },
    bedrock: {
      model: "amazon.titan-embed-text-v2:0",
      maxBatchInputs: 1,
      paced: true,
    },
  }

/** The embedding settings that `route` changes (none for OpenRouter). */
export function planeEmbeddingOverrides(
  route: PlaneModelRoute | null,
): EmbeddingOverrides {
  return route ? EMBEDDING_OVERRIDES[route.kind] : {}
}

/**
 * The default vision model of `route`, when `MODEL_VISION_NAME` is not set
 * (`defaultVisionModels`). On Bedrock it is the geographic inference profile
 * of the Region (for example `us.openai.gpt-6.1-terra`), never the global
 * one: Bedrock can process an image only in another Region of the same
 * geography. A Region outside these geographies gets the model id of the
 * Region itself.
 */
export function defaultVisionModel(route: PlaneModelRoute | null): string {
  if (route?.kind !== "bedrock")
    return defaultVisionModels[route?.kind ?? "openrouter"]
  const geography = bedrockGeography(route.region)
  return geography
    ? `${geography}.${defaultVisionModels.bedrock}`
    : defaultVisionModels.bedrock
}

/**
 * What the answer of one call reports: its usage (with the OpenRouter cost)
 * and the upstream provider that answered. Bedrock reports neither.
 */
export type ObservedAnswer = { costUsd?: number; provider?: string }

/**
 * A fetch that reads the usage and the provider of a JSON answer, for the
 * span and the cost count. The adapters keep only the token counts. It
 * reads the global fetch at each call, so the recorder of the evals sees
 * the request.
 */
function observingFetch(observed: ObservedAnswer): typeof fetch {
  const observe = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const response = await globalThis.fetch(input, init)
    if (response.ok) {
      const answer: unknown = await response
        .clone()
        .json()
        .catch(() => undefined)
      if (answer && typeof answer === "object") {
        const { usage, provider } = answer as {
          usage?: unknown
          provider?: unknown
        }
        const cost = gatewayCost(usage)
        if (cost !== undefined) observed.costUsd = cost
        if (typeof provider === "string") observed.provider = provider
      }
    }
    return response
  }
  return observe as typeof fetch
}

/**
 * The Bedrock embedding adapter with one attempt for each call: the AWS SDK
 * does not retry. Then `embedTexts` sees each throttle, and its pacer
 * slows down. The adapter has no setting for it, so this changes the client
 * settings of the adapter.
 */
class OneAttemptBedrockEmbedding extends BedrockEmbeddingAdapter<BedrockEmbeddingModel> {
  protected override buildClientConfig(
    ...settings: Parameters<
      BedrockEmbeddingAdapter<BedrockEmbeddingModel>["buildClientConfig"]
    >
  ) {
    return { ...super.buildClientConfig(...settings), maxAttempts: 1 }
  }
}

/** An embedding request of an ingest batch, or of a search question. */
export type EmbeddingPurpose = "ingest" | "query"

/**
 * The `embed()` adapter and model options of one embedding request. No
 * adapter retries an ingest request: `embedTexts` retries it. A query does
 * not retry, but on Bedrock, the AWS SDK retries a throttled query: a query
 * is not paced.
 */
export function planeEmbeddingAdapter(
  route: PlaneModelRoute,
  model: string,
  observed: ObservedAnswer,
  purpose: EmbeddingPurpose,
): { adapter: AnyEmbeddingAdapter; modelOptions?: Record<string, unknown> } {
  if (route.kind === "bedrock") {
    const settings = { region: route.region, auth: "sigv4" as const }
    return {
      adapter:
        purpose === "query"
          ? bedrockEmbedding(model as BedrockEmbeddingModel, settings)
          : new OneAttemptBedrockEmbedding(
              settings,
              model as BedrockEmbeddingModel,
            ),
      modelOptions: { normalize: true },
    }
  }
  const adapter = createOpenaiEmbedding(
    model as OpenAIEmbeddingModel,
    route.apiKey,
    {
      baseURL: route.baseUrl,
      maxRetries: 0,
      fetch: observingFetch(observed),
    },
  )
  if (route.kind === "openai") return { adapter }
  // ZDR endpoints only (ADR-068 decision 7), and for a query the endpoint
  // with the lowest latency first.
  return {
    adapter,
    modelOptions: {
      provider: {
        ...openRouterProvider(),
        ...(purpose === "query" ? { sort: "latency" } : {}),
      },
    },
  }
}

// The image reading is one non-streaming request with the JSON schema
// (`structuredOutput`, `stream: false`), as before CTX-1733: one answer
// holds the usage, the cost and the provider for the span and the cost
// count. `chat()` sends that request only when the adapter does not combine
// the schema with its stream and has no `structuredOutputStream`. The
// adapters of TanStack AI have both, so this turns them off on the instance.
function oneStructuredRequest<T extends AnyTextAdapter>(adapter: T): T {
  Object.defineProperties(adapter, {
    structuredOutputStream: { value: undefined },
    supportsCombinedToolsAndSchema: { value: () => false },
  })
  return adapter
}

/**
 * The `chat()` adapter and model options of one image reading. The adapter
 * does not retry (`readImage` retries), and each attempt stops after
 * `timeoutMs`.
 */
export function planeVisionAdapter(
  route: PlaneModelRoute,
  model: string,
  observed: ObservedAnswer,
  timeoutMs: number,
): { adapter: AnyTextAdapter; modelOptions?: Record<string, unknown> } {
  if (route.kind === "bedrock")
    return {
      adapter: oneStructuredRequest(
        new BedrockTextAdapter(
          {
            region: route.region,
            auth: "sigv4",
            maxRetries: 0,
            timeout: timeoutMs,
          },
          model as BedrockChatModel,
        ),
      ),
    }
  const adapter = oneStructuredRequest(
    new OpenAIChatCompletionsTextAdapter(
      {
        apiKey: route.apiKey,
        baseURL: route.baseUrl,
        maxRetries: 0,
        timeout: timeoutMs,
        fetch: observingFetch(observed),
      },
      model as OpenAIChatModel,
    ),
  )
  if (route.kind === "openai") return { adapter }
  // Each ZDR endpoint of the model that takes the JSON schema can answer.
  return {
    adapter,
    modelOptions: {
      provider: { ...openRouterProvider(), require_parameters: true },
    },
  }
}

/**
 * The HTTP status and the error body of a failed adapter call, also through
 * the `cause` chain of an error of `chat()`. The OpenAI-compatible adapters
 * give `status` and `error`; the AWS SDK gives `$metadata.httpStatusCode`.
 */
export function adapterFailure(error: unknown): {
  status?: number
  body?: string
  /** No answer: a connection error, or no answer within the time limit. */
  noAnswer?: "network" | "timeout"
} {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    if (typeof e !== "object") break
    const record = e as {
      name?: unknown
      status?: unknown
      error?: unknown
      $metadata?: { httpStatusCode?: unknown }
      cause?: unknown
    }
    if (
      record.name === "APIConnectionTimeoutError" ||
      record.name === "TimeoutError"
    )
      return { noAnswer: "timeout" }
    if (record.name === "APIConnectionError") return { noAnswer: "network" }
    const status =
      typeof record.status === "number"
        ? record.status
        : typeof record.$metadata?.httpStatusCode === "number"
          ? record.$metadata.httpStatusCode
          : undefined
    // Status 0: the HTTP client of the adapter got no answer at all.
    if (status === 0) return { noAnswer: "network" }
    if (status !== undefined)
      return {
        status,
        body:
          record.error !== undefined
            ? JSON.stringify({ error: record.error })
            : undefined,
      }
    e = record.cause
  }
  return {}
}
