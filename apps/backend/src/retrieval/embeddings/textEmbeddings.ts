import { createHash } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"

import { embed } from "@tanstack/ai"
import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  isRetryableFetchFailure,
  TransientHttpError,
} from "../../lib/withTransientHttpRetry.js"
import { gatewayRoutingError } from "../../observability/gatewayError.js"
import { withLlmGeneration } from "../../observability/llm-spans.js"
import {
  adapterFailure,
  type ObservedAnswer,
  type PlaneModelRoute,
  planeEmbeddingAdapter,
  planeEmbeddingOverrides,
  planeModelRoute,
} from "../services/planeModels.js"
import { scrubForModel } from "../services/scrubForModel.js"
import { RequestPacer } from "./requestPacer.js"

/*
 * The embedding client of the knowledge plane (ADR-068 decisions 1, 5 and 7).
 * One text model embeds every chunk and every search question in one vector
 * space. The calls go through the `embed()` activity of TanStack AI with the
 * adapter of the install's model provider (`planeModels.ts`): OpenRouter
 * (hosted), an OpenAI-compatible API, or Bedrock. The ingest path
 * (`embedTexts`) sends the chunks in batches, with retries. The query path
 * (`embedQuery`) sends one question, routed by latency, in one attempt. Both
 * return the full vectors. ClickHouse stores each vector as
 * `Array(BFloat16)` and calculates its binary form (`chunks.embedding_bits`)
 * on the server. An image gets no vector: ingest writes a text file beside
 * it (ADR-068 decision 6).
 */

/**
 * A failure of the embedding call: an error status (`status`), an answer of
 * the wrong shape, or model settings with no route to a model. The
 * client throws it for each failure that does not retry. A 429, a 5xx and a
 * network error are `TransientHttpError`s and fetch errors, so that
 * `embedTexts` retries them. The query path does not retry: for a 429, a
 * 5xx or a network error, the plane reader ends the time budget. The
 * message holds no input text.
 */
class EmbeddingError extends Error {
  override readonly name = "EmbeddingError"
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

/**
 * The model settings of the knowledge plane on OpenRouter (hosted). The
 * evals of ADR-069 pick the model, so all of its values are here. The model
 * and the dimension are part of the projection version (ADR-067): a change
 * of one of them makes all stored vectors stale. `planeEmbeddingConfig`
 * gives the settings of the install's model provider.
 */
export const textEmbeddingConfig = {
  /**
   * OpenAI text-embedding-3-large (ADR-068 decision 5). It takes
   * `dimensions` and gives a shortened vector of that length.
   */
  model: "openai/text-embedding-3-large",
  dimensions: 1024,
  /**
   * The most inputs in one request: the limit of the OpenAI and Azure
   * embeddings APIs (2048).
   */
  maxBatchInputs: 2048,
  /*
   * The OpenAI and Azure embeddings APIs take at most 300,000 tokens in one
   * request, summed over its inputs, and 8192 tokens in one input. The
   * client has no tokenizer. A token of the model is at least one byte of
   * UTF-8, so the client limits the UTF-8 bytes to these numbers.
   */
  /** The most UTF-8 bytes in one request, summed over its inputs. */
  maxBatchBytes: 300_000,
  /**
   * The most UTF-8 bytes of one input. A longer input loses its end. A chunk
   * has at most 2048 characters, so only a chunk with a very long title or
   * many 4-byte characters can be longer.
   */
  maxInputBytes: 8192,
  /** The most requests in flight of one `embedTexts` call. */
  concurrency: 4,
  /**
   * The maximum number of attempts of one ingest request (429, 5xx and
   * network errors retry). A query has one attempt (`embedQuery`).
   */
  maxAttempts: 5,
  /** The first backoff. Each retry doubles it, up to `maxBackoffMs`. */
  backoffMs: 500,
  maxBackoffMs: 8000,
  /**
   * Pace the ingest requests to the model in this process (`RequestPacer`),
   * and retry a throttle (429) with no attempt cap. On OpenRouter (hosted),
   * a 429 retries as a 5xx does.
   */
  paced: false,
  /**
   * A paced request stops after a throttle when the provider answered no
   * request of the model since a throttle this long ago.
   */
  maxThrottledMs: 15 * 60_000,
}

type TextEmbeddingConfig = typeof textEmbeddingConfig

/**
 * The vectors of an `embed()` result. No adapter checks the answer of the
 * provider, so this does: an index or a vector of another type gets the
 * fixed error, which holds no text of the answer.
 */
const embeddingsSchema = z.array(
  z.object({
    vector: z.array(z.number()),
    index: z.number().int().nonnegative(),
  }),
)

/**
 * The embedding settings of the install's model provider:
 * `textEmbeddingConfig`, with the model, the batch size and the pacing of its
 * route (`planeEmbeddingOverrides`). On OpenRouter (hosted) it is
 * `textEmbeddingConfig` as it is.
 */
export function planeEmbeddingConfig(): TextEmbeddingConfig {
  return {
    ...textEmbeddingConfig,
    ...planeEmbeddingOverrides(planeModelRoute()),
  }
}

/** One chunk of a document to embed. */
export type EmbeddingInput = {
  text: string
  /** The title of the document of the chunk. */
  documentTitle: string
  /** The 0-based position of the chunk in its document. */
  chunkIndex: number
  chunkCount: number
}

/**
 * The key of the vector of `input`: the SHA-256 (hex) of the model, the
 * dimensions and the text that the request sends. Two inputs with the same
 * key get the same vector, so the writer reuses a stored vector of the key
 * (ADR-067 decision 5). A change of the model or the dimensions changes each
 * key. The request sends the scrubbed text (ADR-072), so the input must be
 * scrubbed first (`scrubForModel`): then a new scrubber gives a new
 * key for each text that it changes.
 */
export function embeddingKey(
  input: EmbeddingInput,
  config: TextEmbeddingConfig = planeEmbeddingConfig(),
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.model,
        config.dimensions,
        chunkText(input, config),
      ]),
    )
    .digest("hex")
}

/**
 * Embed the chunks of documents in the one vector space of the knowledge
 * plane (the ingest path). The result has the order of `inputs`. One request
 * holds as many inputs as `maxBatchInputs` and `maxBatchBytes` allow, and
 * at most `concurrency` requests are in flight. On OpenRouter, every request
 * sets `provider.data_collection: "deny"` and `provider.zdr: true`, so
 * OpenRouter routes it only to a ZDR endpoint. A 429, a 5xx and a network error retry
 * with backoff, up to `maxAttempts`. With `paced` (Bedrock), each request
 * waits for its turn of the pacer of the model, and a 429 retries at the
 * turn that the pacer gives, with no attempt cap, until the provider
 * answered no request for `maxThrottledMs`.
 * `onRequest` is called before each HTTP request, also before each retry.
 */
export async function embedTexts(
  rawInputs: EmbeddingInput[],
  config: TextEmbeddingConfig = planeEmbeddingConfig(),
  onRequest?: () => void,
): Promise<number[][]> {
  if (rawInputs.length === 0) return []
  // Scrubbed whole, before `chunkText` cuts an input to `maxInputBytes`: a
  // cut can remove the end of a secret, and then no rule finds it.
  const inputs = await scrubForModel(rawInputs)

  const pacer = config.paced ? pacerOf(config.model) : undefined
  const embedBatch = async (texts: string[]): Promise<number[][]> => {
    for (let attempt = 1; ;) {
      const round = await pacer?.turn()
      try {
        onRequest?.()
        const vectors = await embedRequest(texts, config)
        pacer?.answered()
        return vectors
      } catch (err) {
        if (
          pacer &&
          round !== undefined &&
          err instanceof TransientHttpError &&
          err.status === 429
        ) {
          if (pacer.throttled(round) < config.maxThrottledMs) continue
          throw err
        }
        // A 429, a 5xx and a network error of fetch (no answer) retry. The
        // message of a network error holds no input text.
        if (!isRetryableFetchFailure(err) || attempt >= config.maxAttempts)
          throw err
        await sleep(
          Math.min(config.backoffMs * 2 ** (attempt - 1), config.maxBackoffMs),
        )
        attempt++
      }
    }
  }

  // A batch closes before the input that would put it over a limit.
  const batches: string[][] = []
  let bytes = 0
  for (const text of inputs.map((input) => chunkText(input, config))) {
    const size = Buffer.byteLength(text, "utf8")
    const last = batches.at(-1)
    if (
      last &&
      last.length < config.maxBatchInputs &&
      bytes + size <= config.maxBatchBytes
    ) {
      last.push(text)
      bytes += size
    } else {
      batches.push([text])
      bytes = size
    }
  }
  // After a failure, no new request starts.
  return (
    await mapWithConcurrency(batches, config.concurrency, embedBatch)
  ).flat()
}

/**
 * The pacer of each paced model in this process. The quota of a model is
 * for the account, so all ingest requests of the process to the model share
 * one pacer.
 */
const pacers = new Map<string, RequestPacer>()

function pacerOf(model: string): RequestPacer {
  const known = pacers.get(model)
  if (known) return known
  const pacer = new RequestPacer()
  pacers.set(model, pacer)
  return pacer
}

/**
 * Embed one search question (the query path), as it is, up to
 * `maxInputBytes`: the model needs no instruction line. The request has the provider block of `embedTexts`, and
 * it asks OpenRouter to sort the ZDR endpoints by latency, with its default
 * fallback (ADR-068 decision 7). The query has a time budget, so a failure
 * does not retry: the search returns partial.
 */
export async function embedQuery(
  text: string,
  config: TextEmbeddingConfig = planeEmbeddingConfig(),
): Promise<number[]> {
  // Scrubbed whole before the cut, as in `embedTexts`.
  const [vector] = await embedRequest(
    [fitInput(await scrubForModel(text), config.maxInputBytes)],
    config,
    "latency",
  )
  if (!vector)
    throw new EmbeddingError("The embedding endpoint returned no vector")
  return vector
}

/**
 * One `embed()` call with `texts`, in one span. On OpenRouter, the provider
 * block has the ZDR fields, and `sort` when it is set. The span holds
 * counts, never content.
 */
function embedRequest(
  texts: string[],
  config: TextEmbeddingConfig,
  sort?: "latency",
): Promise<number[][]> {
  assertNotInOrgDbContext()
  // With no route, no content goes to a model.
  const route = planeModelRoute()
  if (!route)
    throw new EmbeddingError(
      "The knowledge embeddings need MODEL_PROVIDER openrouter or openai-like with MODEL_PROVIDER_API_KEY, or bedrock with an AWS region.",
    )
  const count = texts.length
  let usage: { input?: number; cost?: number } | undefined
  return withLlmGeneration(
    {
      name: "embeddings.embedTexts",
      operation: "embeddings",
      model: config.model,
      provider: route.kind,
      attributes: { "ctxpipe.embeddings.text_count": count },
      resultAttributes: () => ({
        "ctxpipe.embeddings.count": count,
        "ctxpipe.embeddings.dimensions": config.dimensions,
      }),
      usageSoFar: () => usage,
    },
    async () => {
      const observed: ObservedAnswer = {}
      const { adapter, modelOptions } = planeEmbeddingAdapter(
        route,
        config.model,
        observed,
        sort,
      )
      const result = await embed({
        adapter,
        input: texts,
        dimensions: config.dimensions,
        modelOptions,
        // No log of the SDK: an error can hold response text, and that can
        // echo the input.
        debug: false,
      }).catch((error: unknown) => {
        throw embeddingErrorOf(error, config.model, route)
      })
      // A count that is not a whole number (for example text of a gateway)
      // does not reach the span.
      const input = z
        .number()
        .int()
        .nonnegative()
        .safeParse(result.usage?.promptTokens).data
      usage = {
        ...(input !== undefined ? { input } : {}),
        ...(observed.costUsd !== undefined ? { cost: observed.costUsd } : {}),
      }
      const embeddings = embeddingsSchema.safeParse(result.embeddings)
      if (!embeddings.success)
        throw new EmbeddingError(
          "Embedding response is not valid JSON of the expected shape",
        )
      return vectorsInOrder(
        embeddings.data.map(({ vector, index }) => ({
          embedding: vector,
          index,
        })),
        count,
        config.dimensions,
      )
    },
  )
}

/**
 * The error of a failed `embed()` call, with no text of the request or the
 * answer: the provider can echo the input, and the span status copies the
 * error message. Only a fixed routing message of OpenRouter stays. A 429, a
 * 5xx and no answer can retry (`isRetryableFetchFailure`).
 */
function embeddingErrorOf(
  error: unknown,
  model: string,
  route: PlaneModelRoute,
): Error {
  const failure = adapterFailure(error)
  if (failure.status !== undefined) {
    const routing =
      route.kind === "openrouter" && failure.body
        ? gatewayRoutingError(failure.body, model)
        : undefined
    const message = `Embedding request failed: HTTP ${failure.status}${routing ? `: ${routing}` : ""}`
    return failure.status === 429 || failure.status >= 500
      ? new TransientHttpError(message, failure.status)
      : new EmbeddingError(message, failure.status)
  }
  if (failure.noAnswer || isRetryableFetchFailure(error))
    return new TypeError("fetch failed: the embedding request got no answer")
  return new EmbeddingError(
    "Embedding response is not valid JSON of the expected shape",
  )
}

/**
 * The text of one chunk: one line of context, the document title and the
 * chunk position (ADR-068 decision 5), up to `maxInputBytes`.
 */
function chunkText(input: EmbeddingInput, config: TextEmbeddingConfig): string {
  const title = input.documentTitle.replace(/\s+/g, " ").trim()
  const context = `${title} (part ${input.chunkIndex + 1} of ${input.chunkCount})`
  return fitInput(`${context}\n\n${input.text}`, config.maxInputBytes)
}

/** The start of `text` with at most `maxBytes` bytes of UTF-8, at a code point. */
function fitInput(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const point of text) {
    bytes += Buffer.byteLength(point, "utf8")
    if (bytes > maxBytes) break
    end += point.length
  }
  return text.slice(0, end)
}

/**
 * The vectors of an answer to a request with `count` inputs, in the order of
 * the inputs. The answer can give them in another order: `index` says which
 * input each vector belongs to.
 */
function vectorsInOrder(
  rows: { embedding: number[]; index: number }[],
  count: number,
  dimensions: number,
): number[][] {
  if (rows.length !== count)
    throw new EmbeddingError(`Expected ${count} embeddings, got ${rows.length}`)
  const vectors = new Array<number[] | undefined>(count)
  for (const row of rows) {
    if (row.index >= count || vectors[row.index])
      throw new EmbeddingError(`Unexpected embedding index ${row.index}`)
    if (row.embedding.length !== dimensions)
      throw new EmbeddingError(
        `Expected ${dimensions} dimensions at index ${row.index}, got ${row.embedding.length}`,
      )
    vectors[row.index] = row.embedding
  }
  return vectors.map((vector) => vector ?? [])
}
