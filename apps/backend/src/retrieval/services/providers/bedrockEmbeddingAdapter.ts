import {
  type EmbeddingResult,
  requireTextOnlyEmbeddingInput,
} from "@tanstack/ai"
import {
  BedrockEmbeddingAdapter,
  type bedrockEmbedding,
} from "@tanstack/ai-bedrock"
import { z } from "zod"

import type { EmbeddingPurpose } from "../planeModels.js"

// The adapter type lists only the model ids of the adapter. A Bedrock
// inference profile and Cohere Embed v4 are not on that list.
type BedrockEmbeddingModel = Parameters<typeof bedrockEmbedding>[0]
type EmbeddingOptions = Parameters<
  BedrockEmbeddingAdapter<BedrockEmbeddingModel>["createEmbeddings"]
>[0]

/** Cohere Embed v4 takes at most 96 texts in one call. */
export const COHERE_EMBED_V4_MAX_TEXTS = 96

/**
 * The largest `output_dimension` of Cohere Embed v4 (256, 512, 1024 or
 * 1536). The old knowledge store asks for it, and pads it to 2000.
 */
export const COHERE_EMBED_V4_MAX_DIMENSIONS = 1536

/**
 * True for Cohere Embed v4 (`cohere.embed-v4:0`), also through an inference
 * profile (`us.`, `eu.`, `global.`, ...).
 */
export function isCohereEmbedV4(model: string): boolean {
  return /^(?:[a-z-]+\.)?cohere\.embed-v4(?::|$)/i.test(model)
}

/**
 * A throttle of Bedrock: the AWS SDK gives it as `ThrottlingException`. The
 * plane path (`embedTexts`) sees it as a `TransientHttpError` 429, because
 * its errors hold no text of the answer.
 */
export function isBedrockThrottle(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "ThrottlingException"
}

/**
 * The Bedrock embedding adapter of TanStack AI, with Cohere Embed v4
 * (CTX-1785). The adapter has no Cohere Embed v4, so this class sends its
 * request body through the `invokeModel` seam of the adapter: all `texts`
 * of the call in one InvokeModel request, the `input_type` of the
 * `inputType` model option, and `output_dimension` from `dimensions`. Each
 * other model (Titan Text Embeddings V2, Cohere Embed v3) goes to the
 * adapter as it is.
 *
 * For an ingest request, the AWS SDK makes one attempt, so that the caller
 * sees each throttle and its pacer slows down. A query keeps the retries of
 * the AWS SDK: a query is not paced.
 */
export class CohereV4BedrockEmbedding extends BedrockEmbeddingAdapter<BedrockEmbeddingModel> {
  constructor(
    region: string,
    model: string,
    private readonly purpose: EmbeddingPurpose,
  ) {
    super({ region, auth: "sigv4" }, model as BedrockEmbeddingModel)
  }

  protected override buildClientConfig(
    ...settings: Parameters<
      BedrockEmbeddingAdapter<BedrockEmbeddingModel>["buildClientConfig"]
    >
  ) {
    const config = super.buildClientConfig(...settings)
    return this.purpose === "ingest" ? { ...config, maxAttempts: 1 } : config
  }

  override async createEmbeddings(
    options: EmbeddingOptions,
  ): Promise<EmbeddingResult> {
    if (!isCohereEmbedV4(options.model)) return super.createEmbeddings(options)
    const { modelOptions } = options
    const answer = await this.invokeModel(
      options.model,
      {
        texts: requireTextOnlyEmbeddingInput(
          options.input,
          this.name,
          options.model,
        ),
        input_type:
          modelOptions && "inputType" in modelOptions
            ? modelOptions.inputType
            : undefined,
        embedding_types: ["float"],
        ...(options.dimensions !== undefined
          ? { output_dimension: options.dimensions }
          : {}),
      },
      options.abortSignal,
    )
    // The answer also echoes the texts, so the error holds no part of it.
    const parsed = z
      .object({
        embeddings: z.object({ float: z.array(z.array(z.number())) }),
      })
      .safeParse(answer)
    if (!parsed.success)
      throw new Error("Bedrock embedding response has no float vectors")
    return {
      id: this.generateId(),
      model: options.model,
      embeddings: parsed.data.embeddings.float.map((vector, index) => ({
        vector,
        index,
      })),
    }
  }
}
