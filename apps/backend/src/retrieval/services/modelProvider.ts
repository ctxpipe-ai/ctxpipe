import { embed } from "@tanstack/ai"
import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { gatewayCost } from "../../observability/gatewayCost.js"
import {
  type LlmUsage,
  withLlmGeneration,
} from "../../observability/llm-spans.js"
import { pacerOf } from "../embeddings/requestPacer.js"
import {
  type ModelParams,
  mergeModelParams,
  restrictModelParamsForProvider,
} from "./modelParams.js"
import {
  dropEmptyEnvValues,
  modelNameShape,
  tierModelSpec,
} from "./modelTierSpecs.js"
import {
  DEFAULT_OPENROUTER_BASE,
  withProviderBlock,
} from "./openRouterProvider.js"
import { modelParamsFromSpec, modelSpecBase } from "./parseModelSpec.js"
import type { EmbeddingPurpose } from "./planeModels.js"
import { azureModelProvider } from "./providers/azureModelProvider.js"
import {
  COHERE_EMBED_V4_MAX_DIMENSIONS,
  COHERE_EMBED_V4_MAX_TEXTS,
  CohereV4BedrockEmbedding,
  isBedrockThrottle,
  isCohereEmbedV4,
} from "./providers/bedrockEmbeddingAdapter.js"
import { bedrockModelProvider } from "./providers/bedrockModelProvider.js"
import { resolveBedrockRegion } from "./providers/bedrockRegion.js"
import { openAILikeModelProvider } from "./providers/openAILikeModelProvider.js"
import { openrouterModelProvider } from "./providers/openrouterModelProvider.js"
import type {
  ModelProviderKind,
  ModelTier,
  ProviderCallOpts,
} from "./providers/providerTypes.js"
import { scrubForModel } from "./scrubForModel.js"

const EMBEDDING_DIMENSIONS = 2000

/**
 * The OpenRouter base URL and key of the backend model settings, or null
 * when the settings do not point at OpenRouter. A model that is only on
 * OpenRouter (Jev, the vision model) gets null for a deployment with
 * `MODEL_PROVIDER` `bedrock` or `azure`: its content must not go to a
 * provider that the operator did not choose.
 */
export function openRouterSettings(): { base: string; apiKey: string } | null {
  const settings = z
    .preprocess(
      dropEmptyEnvValues,
      z.object({
        MODEL_PROVIDER: z.string().default("openai-like"),
        MODEL_PROVIDER_API_KEY: z.string().optional(),
        MODEL_PROVIDER_URL: z.string().url().default(DEFAULT_OPENROUTER_BASE),
      }),
    )
    .safeParse(process.env)
  if (
    !settings.success ||
    !["openrouter", "openai-like"].includes(settings.data.MODEL_PROVIDER) ||
    !settings.data.MODEL_PROVIDER_API_KEY
  )
    return null
  return {
    base: settings.data.MODEL_PROVIDER_URL,
    apiKey: settings.data.MODEL_PROVIDER_API_KEY,
  }
}

const modelProviderSchema = z.enum([
  "openai-like",
  "openrouter",
  "azure",
  "bedrock",
])

const modelEnvSchema = z.preprocess(
  dropEmptyEnvValues,
  z
    .object({
      MODEL_PROVIDER: modelProviderSchema.default("openai-like"),
      MODEL_PROVIDER_API_KEY: z.string().optional(),
      MODEL_PROVIDER_URL: z.string().url().optional(),
      MODEL_BEDROCK_AWS_REGION: z.string().optional(),
      ...modelNameShape,
    })
    .superRefine((data, ctx) => {
      if (data.MODEL_PROVIDER === "azure") {
        if (!data.MODEL_PROVIDER_URL?.trim()) {
          ctx.addIssue({
            code: "custom",
            message: `MODEL_PROVIDER_URL is required when MODEL_PROVIDER is ${data.MODEL_PROVIDER}`,
            path: ["MODEL_PROVIDER_URL"],
          })
        }
      }

      if (
        data.MODEL_PROVIDER !== "bedrock" &&
        !data.MODEL_PROVIDER_API_KEY?.trim()
      ) {
        ctx.addIssue({
          code: "custom",
          message: "MODEL_PROVIDER_API_KEY is required for LLM operations",
          path: ["MODEL_PROVIDER_API_KEY"],
        })
      }
    }),
)

/** True when the deployment sets enough model settings for `getModel`. */
export function modelProviderConfigured(): boolean {
  return modelEnvSchema.safeParse(process.env).success
}

type GetModelOptions = {
  /** Fixed-purpose model selection; bypasses the configurable tier fallback chain. */
  model?: string
  temperature?: number
  /** When false, merges reasoning.effort=none over the tier model spec. */
  reasoning?: boolean
  /** Legacy transport setting. Host calls always use a single response. */
  streaming?: boolean
  /** The generation span name of host calls. */
  name?: string
  /** Name of the forced structured output tool. */
  outputName?: string
}

function uniqueModelChain(ids: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const base = modelSpecBase(id)
    if (!base) continue
    if (seen.has(base)) continue
    seen.add(base)
    out.push(base)
  }
  return out
}

function resolveChatBaseUrl(
  provider: ModelProviderKind,
  url: string | undefined,
): string {
  if (provider === "azure") {
    return url as string
  }
  return url?.trim() ? url : DEFAULT_OPENROUTER_BASE
}

function buildModelParamsForSpec(
  spec: string,
  reasoningOverride?: boolean,
): ModelParams | undefined {
  let params = modelParamsFromSpec(spec)
  if (reasoningOverride === false) {
    params = mergeModelParams(params, { reasoning: { effort: "none" } })
  }
  return Object.keys(params).length > 0 ? params : undefined
}

/** Resolve the shared deployment settings for host and legacy calls. */
export function modelCallSettings(tier: ModelTier, options?: GetModelOptions) {
  const env = modelEnvSchema.parse(process.env)
  const fast = env.MODEL_FAST_NAME
  const medium = env.MODEL_MEDIUM_NAME
  const high = env.MODEL_HIGH_NAME
  const primarySpec = options?.model ?? tierModelSpec(tier, env)
  const rawModels = options?.model
    ? [options.model]
    : tier === "fast"
      ? [fast, medium, high]
      : tier === "medium"
        ? [medium, fast, high]
        : [high, medium, fast]
  const models = uniqueModelChain(rawModels)

  const modelParams = restrictModelParamsForProvider(
    buildModelParamsForSpec(primarySpec, options?.reasoning),
    env.MODEL_PROVIDER,
  )

  const callOpts: ProviderCallOpts = {
    models,
    modelParams,
    apiKey: env.MODEL_PROVIDER_API_KEY?.trim() ?? "",
    temperature: options?.temperature,
    streaming: options?.streaming,
    name: options?.name,
    outputName: options?.outputName,
    env: {
      MODEL_PROVIDER_URL: env.MODEL_PROVIDER_URL,
      MODEL_BEDROCK_AWS_REGION: env.MODEL_BEDROCK_AWS_REGION,
      AWS_REGION: process.env.AWS_REGION,
      AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
    },
  }

  return { provider: env.MODEL_PROVIDER, callOpts }
}

/** Return a TanStack adapter for one host model call. */
export function getModel(tier: ModelTier, options?: GetModelOptions) {
  const { provider, callOpts } = modelCallSettings(tier, options)
  let providerFn = openAILikeModelProvider
  if (provider === "bedrock") providerFn = bedrockModelProvider
  if (provider === "azure") providerFn = azureModelProvider
  if (provider === "openrouter") providerFn = openrouterModelProvider
  return providerFn(callOpts).chat
}

/** Max texts per OpenAI-compatible `/embeddings` request. */
const EMBEDDING_BATCH_SIZE = 64

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return []
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function assertEmbeddingDims(embedding: number[], index?: number): number[] {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    const where = index === undefined ? "" : ` at index ${index}`
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS} dimensions${where}, got ${embedding.length}`,
    )
  }
  return embedding
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined
}

/** OpenAI-compatible `/embeddings` usage. Omit keys the provider did not send. */
function usageFromOpenAiCompatible(usage: unknown): LlmUsage | undefined {
  if (usage == null || typeof usage !== "object") return undefined
  const record = usage as Record<string, unknown>
  const input = nonNegativeInt(record.prompt_tokens)
  const cost = gatewayCost(record)
  if (input === undefined && cost === undefined) return undefined
  return {
    ...(input !== undefined ? { input } : {}),
    ...(cost !== undefined ? { cost } : {}),
  }
}

function addOptionalCount(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return left + right
}

function addUsage(
  left: LlmUsage | undefined,
  right: LlmUsage | undefined,
): LlmUsage | undefined {
  if (!left) return right
  if (!right) return left
  const input = addOptionalCount(left.input, right.input)
  const cost = addOptionalCount(left.cost, right.cost)
  if (input === undefined && cost === undefined) return undefined
  return {
    ...(input !== undefined ? { input } : {}),
    ...(cost !== undefined ? { cost } : {}),
  }
}

/** The embedding model id that `generateEmbeddings` calls. */
export function embeddingModelId(): string {
  return modelSpecBase(modelEnvSchema.parse(process.env).MODEL_EMBEDDING_NAME)
}

/**
 * The 2000-dimensional embeddings of many texts for the old knowledge store
 * (the ingest path). OpenAI-compatible providers receive `input: string[]`
 * in chunks. Bedrock gets batches through `embed()`, paced
 * (`embedOnBedrock`).
 */
export function generateEmbeddings(
  rawTexts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  return embedForOldStore(rawTexts, signal, "ingest")
}

async function embedForOldStore(
  rawTexts: string[],
  signal: AbortSignal | undefined,
  purpose: EmbeddingPurpose,
): Promise<number[][]> {
  if (rawTexts.length === 0) return []
  assertNotInOrgDbContext()
  const texts = await scrubForModel(rawTexts)

  const env = modelEnvSchema.parse(process.env)
  const embeddingModel = modelSpecBase(env.MODEL_EMBEDDING_NAME)

  let usage: LlmUsage | undefined
  return withLlmGeneration(
    {
      name: "modelProvider.generateEmbeddings",
      operation: "embeddings",
      model: embeddingModel,
      provider: env.MODEL_PROVIDER,
      attributes: {
        "ctxpipe.embeddings.text_count": texts.length,
        "ctxpipe.embeddings.total_characters": texts.reduce(
          (sum, text) => sum + text.length,
          0,
        ),
      },
      resultAttributes: (embeddings) => ({
        "ctxpipe.embeddings.count": embeddings.length,
        "ctxpipe.embeddings.dimensions": EMBEDDING_DIMENSIONS,
      }),
      // Also when a later batch fails: the batches before it were paid for.
      usageSoFar: () => usage,
    },
    async () => {
      if (env.MODEL_PROVIDER === "bedrock")
        return embedOnBedrock(texts, {
          model: embeddingModel,
          region: resolveBedrockRegion({
            ...env,
            AWS_REGION: process.env.AWS_REGION,
            AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
          }),
          purpose,
          // A question is a query, and the stored chunks are documents.
          inputType: purpose === "query" ? "search_query" : "search_document",
          signal,
        })
      const embedUrl = `${resolveChatBaseUrl(env.MODEL_PROVIDER, env.MODEL_PROVIDER_URL).replace(/\/$/, "")}/embeddings`
      let providerFn = openAILikeModelProvider
      if (env.MODEL_PROVIDER === "azure") providerFn = azureModelProvider
      if (env.MODEL_PROVIDER === "openrouter")
        providerFn = openrouterModelProvider
      const { fetch: doFetch } = providerFn({
        models: [embeddingModel],
        apiKey: env.MODEL_PROVIDER_API_KEY?.trim() ?? "",
        env: { MODEL_PROVIDER_URL: env.MODEL_PROVIDER_URL },
      })
      const out = new Array<number[]>(texts.length)

      for (const [chunkOffset, chunk] of chunkArray(
        texts,
        EMBEDDING_BATCH_SIZE,
      ).entries()) {
        const baseIndex = chunkOffset * EMBEDDING_BATCH_SIZE
        signal?.throwIfAborted()
        const res = await doFetch(embedUrl, {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            withProviderBlock(env.MODEL_PROVIDER, embedUrl, {
              model: embeddingModel,
              input: chunk,
              dimensions: EMBEDDING_DIMENSIONS,
            }),
          ),
        })

        if (!res.ok) {
          throw new Error(`Embedding failed: ${res.status} ${await res.text()}`)
        }

        const data = (await res.json()) as {
          data?: { embedding?: number[]; index?: number }[]
          usage?: unknown
        }
        usage = addUsage(usage, usageFromOpenAiCompatible(data.usage))
        const rows = data.data ?? []
        if (rows.length !== chunk.length) {
          throw new Error(
            `Expected ${chunk.length} embeddings, got ${rows.length}`,
          )
        }
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (!row) continue
          const localIndex = typeof row.index === "number" ? row.index : i
          const globalIndex = baseIndex + localIndex
          out[globalIndex] = assertEmbeddingDims(
            row.embedding ?? [],
            globalIndex,
          )
        }
      }

      for (let i = 0; i < out.length; i++) {
        if (!out[i]) {
          throw new Error(`Missing embedding at index ${i}`)
        }
      }
      return out
    },
  )
}

/**
 * The 2000-dimensional embeddings of the old knowledge store on Bedrock
 * (CTX-1785): the Cohere model of `MODEL_EMBEDDING_NAME` through the
 * `embed()` activity, with up to 96 texts in each call. Cohere Embed v4
 * gives 1536 dimensions, and each vector gets zeros up to 2000. Each ingest
 * request waits for its turn of the pacer of the model, and a throttle sends
 * it again at its next turn (CTX-1777). A query is not paced, and the AWS
 * SDK retries a throttled query. The texts must be scrubbed (ADR-072).
 */
export async function embedOnBedrock(
  texts: string[],
  call: {
    model: string
    region: string
    purpose: EmbeddingPurpose
    /** The Cohere input type of the texts. */
    inputType: "search_document" | "search_query"
    signal?: AbortSignal
  },
): Promise<number[][]> {
  const adapter = new CohereV4BedrockEmbedding(
    call.region,
    call.model,
    call.purpose,
  )
  const pacer = call.purpose === "ingest" ? pacerOf(call.model) : undefined
  const vectors: number[][] = []
  for (const batch of chunkArray(texts, COHERE_EMBED_V4_MAX_TEXTS)) {
    const request = () =>
      embed({
        adapter,
        input: batch,
        dimensions: isCohereEmbedV4(call.model)
          ? COHERE_EMBED_V4_MAX_DIMENSIONS
          : undefined,
        modelOptions: { inputType: call.inputType },
        abortSignal: call.signal,
        // No log of the SDK: an error can hold response text, and that can
        // echo the input.
        debug: false,
      })
    const result = await (pacer
      ? pacer.send(request, isBedrockThrottle)
      : request())
    if (result.embeddings.length !== batch.length)
      throw new Error(
        `Expected ${batch.length} embeddings, got ${result.embeddings.length}`,
      )
    const ordered = new Array<number[]>(batch.length)
    for (const { vector, index } of result.embeddings) ordered[index] = vector
    for (const [index, vector] of ordered.entries()) {
      if (!vector || vector.length > EMBEDDING_DIMENSIONS)
        throw new Error(
          `Expected ${EMBEDDING_DIMENSIONS} dimensions at index ${vectors.length + index}, got ${vector?.length ?? 0}`,
        )
      vectors.push([
        ...vector,
        ...new Array<number>(EMBEDDING_DIMENSIONS - vector.length).fill(0),
      ])
    }
  }
  return vectors
}

/**
 * The 2000-dimensional embedding of one search question for the old
 * knowledge store. It is not paced (`embedOnBedrock`).
 */
export async function generateEmbedding(
  text: string,
  signal?: AbortSignal,
): Promise<number[]> {
  const [embedding] = await embedForOldStore([text], signal, "query")
  if (!embedding) {
    throw new Error("Expected 1 embedding, got 0")
  }
  return embedding
}
