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
  type BedrockConverseConfig,
  type BedrockConverseModels as BedrockConverseModel,
  BedrockConverseTextAdapter,
  BedrockTextAdapter,
} from "@tanstack/ai-bedrock"
import {
  createOpenaiEmbedding,
  OpenAIChatCompletionsTextAdapter,
} from "@tanstack/ai-openai"

import {
  bedrockPlaneEmbeddingModel,
  bedrockProfileGeography,
  bedrockVisionModel,
} from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import { gatewayCost } from "../../observability/gatewayCost.js"
import { openRouterSettings } from "./modelProvider.js"
import { defaultVisionModels } from "./modelTierSpecs.js"
import { isOpenRouterCall, openRouterProvider } from "./openRouterProvider.js"
import {
  COHERE_EMBED_V4_MAX_TEXTS,
  CohereV4BedrockEmbedding,
} from "./providers/bedrockEmbeddingAdapter.js"
import { resolveBedrockRegion } from "./providers/bedrockRegion.js"

// The adapter types list only the model ids of their own vendor. OpenRouter,
// a compatible server and a Bedrock inference profile take others, so a
// model id of the settings goes in as the type of its adapter.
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
 * - Bedrock in the US or the EU: Cohere Embed v4 at 1024 dimensions
 *   (CTX-1785), through the inference profile of the geography (`us.`,
 *   `eu.`). It can process the text in another Region of the same
 *   geography. One call takes up to 96 texts. The default quotas of a new
 *   AWS account for these profiles are 20 calls and 300,000 tokens a
 *   minute.
 * - Bedrock in another Region: Titan Text Embeddings V2 in the Region. Bedrock
 *   has no other geographic profile of Cohere Embed v4, and its global
 *   profile can process the text in any commercial Region, so the text stays
 *   in the Region. Titan takes one text for each call, and the default
 *   quota of a new AWS account is 60 calls a minute.
 * On Bedrock, the requests are paced (CTX-1777).
 */
type EmbeddingOverrides = {
  model?: string
  maxBatchInputs?: number
  paced?: boolean
}

/** The embedding settings that `route` changes (none for OpenRouter). */
export function planeEmbeddingOverrides(
  route: PlaneModelRoute | null,
): EmbeddingOverrides {
  if (route?.kind === "openai") return { model: "text-embedding-3-large" }
  if (route?.kind !== "bedrock") return {}
  return {
    model: bedrockPlaneEmbeddingModel(route.region),
    maxBatchInputs: bedrockProfileGeography(route.region)
      ? COHERE_EMBED_V4_MAX_TEXTS
      : 1,
    paced: true,
  }
}

/**
 * The default vision model of `route`, when `MODEL_VISION_NAME` is not set
 * (`defaultVisionModels`). On Bedrock it is `bedrockVisionModel` of the
 * Region.
 */
export function defaultVisionModel(route: PlaneModelRoute | null): string {
  if (route?.kind === "bedrock") return bedrockVisionModel(route.region)
  return defaultVisionModels[route?.kind ?? "openrouter"]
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

/** An embedding request of an ingest batch, or of a search question. */
export type EmbeddingPurpose = "ingest" | "query"

/**
 * The `embed()` adapter and model options of one embedding request. No
 * adapter retries an ingest request: `embedTexts` retries it. A query does
 * not retry, but on Bedrock, the AWS SDK retries a throttled query: a query
 * is not paced. Cohere Embed v4 on Bedrock embeds a chunk as a document and
 * a question as a query.
 */
export function planeEmbeddingAdapter(
  route: PlaneModelRoute,
  model: string,
  observed: ObservedAnswer,
  purpose: EmbeddingPurpose,
): { adapter: AnyEmbeddingAdapter; modelOptions?: Record<string, unknown> } {
  if (route.kind === "bedrock") {
    return {
      adapter: new CohereV4BedrockEmbedding(route.region, model, purpose),
      // Cohere reads `inputType`, Titan `normalize`.
      modelOptions: {
        inputType: purpose === "query" ? "search_query" : "search_document",
        normalize: true,
      },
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
 * The Converse adapter with one attempt that stops after `timeoutMs`, as the
 * other image adapters (`readImage` retries).
 */
class OneAttemptConverse extends BedrockConverseTextAdapter<BedrockConverseModel> {
  constructor(
    config: BedrockConverseConfig,
    model: BedrockConverseModel,
    private readonly timeoutMs: number,
  ) {
    super(config, model)
  }

  protected override buildClientConfig(
    ...args: Parameters<
      BedrockConverseTextAdapter<BedrockConverseModel>["buildClientConfig"]
    >
  ) {
    return {
      ...super.buildClientConfig(...args),
      maxAttempts: 1,
      requestHandler: { requestTimeout: this.timeoutMs },
    }
  }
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
        // The OpenAI-compatible endpoint of Bedrock serves only OpenAI
        // models. Another model, such as Nova 2 Lite (the default in the US
        // and the EU), answers through Converse.
        /^(?:[a-z-]+\.)?openai\./.test(model)
          ? new BedrockTextAdapter(
              {
                region: route.region,
                auth: "sigv4",
                maxRetries: 0,
                timeout: timeoutMs,
              },
              model as BedrockChatModel,
            )
          : new OneAttemptConverse(
              { region: route.region, auth: "sigv4" },
              model as BedrockConverseModel,
              timeoutMs,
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
 * give `status` and `error`; the AWS SDK gives `$metadata.httpStatusCode`,
 * or the `code` of a Node.js system error when it got no answer.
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
      code?: unknown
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
    // The AWS SDK gives the Node.js error of a failed connection: a system
    // error such as ECONNREFUSED or ENOTFOUND, a TLS error such as
    // CERT_HAS_EXPIRED or ERR_TLS_CERT_ALTNAME_INVALID, or an HTTP/2 error
    // such as ERR_HTTP2_STREAM_ERROR.
    if (
      typeof record.code === "string" &&
      /^(?:E[A-Z]+|CERT_[A-Z_]+|ERR_(?:TLS|HTTP2)_[A-Z0-9_]+)$/.test(
        record.code,
      )
    )
      return { noAnswer: "network" }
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
