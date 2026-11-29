import {
  type EmbeddingOptions,
  type EmbeddingResult,
  requireTextOnlyEmbeddingInput,
} from "@tanstack/ai"
import {
  BedrockEmbeddingAdapter,
  type bedrockEmbedding,
} from "@tanstack/ai-bedrock"

// The adapter type lists only the model ids of the adapter. A Bedrock
// inference profile and Cohere Embed v4 are not on that list.
type BedrockEmbeddingModel = Parameters<typeof bedrockEmbedding>[0]

/** Cohere Embed v4 takes at most 96 texts in one call. */
export const COHERE_EMBED_V4_MAX_TEXTS = 96

/**
 * True for Cohere Embed v4 (`cohere.embed-v4:0`), also through an inference
 * profile (`us.`, `eu.`, `global.`, ...).
 */
export function isCohereEmbedV4(model: string): boolean {
  return /^(?:[a-z-]+\.)?cohere\.embed-v4(?::|$)/i.test(model)
}

/**
 * The Bedrock embedding adapter of TanStack AI, with Cohere Embed v4
 * (CTX-1785). The adapter has no Cohere Embed v4, so this class sends its
 * request body through the `invokeModel` seam of the adapter: all `texts`
 * of the call in one InvokeModel request, the `input_type` of the
 * `inputType` model option, and `output_dimension` from `dimensions`. Each
 * other model goes to the adapter as it is.
 *
 * With `maxAttempts` 1, the AWS SDK does not retry, so that the caller sees
 * each throttle and its pacer slows down.
 */
export class BedrockEmbedding extends BedrockEmbeddingAdapter<BedrockEmbeddingModel> {
  constructor(
    settings: { region: string; auth: "sigv4" },
    model: string,
    private readonly maxAttempts?: number,
  ) {
    super(settings, model as BedrockEmbeddingModel)
  }

  protected override buildClientConfig(
    ...settings: Parameters<
      BedrockEmbeddingAdapter<BedrockEmbeddingModel>["buildClientConfig"]
    >
  ) {
    const config = super.buildClientConfig(...settings)
    return this.maxAttempts === undefined
      ? config
      : { ...config, maxAttempts: this.maxAttempts }
  }

  override async createEmbeddings(
    options: EmbeddingOptions<Record<string, unknown>>,
  ): Promise<EmbeddingResult> {
    if (!isCohereEmbedV4(options.model))
      return super.createEmbeddings(options as never)
    const texts = requireTextOnlyEmbeddingInput(
      options.input,
      this.name,
      options.model,
    )
    const answer = await this.invokeModel(
      options.model,
      {
        texts,
        input_type: options.modelOptions?.inputType,
        embedding_types: ["float"],
        ...(options.dimensions !== undefined
          ? { output_dimension: options.dimensions }
          : {}),
      },
      options.abortSignal,
    )
    // With `embedding_types`, the answer is `{ embeddings: { float } }`;
    // without it, `{ embeddings: [...] }`. The answer also echoes the
    // texts, so no error here holds a part of it.
    const embeddings = (answer as { embeddings?: unknown } | null)?.embeddings
    const vectors = Array.isArray(embeddings)
      ? embeddings
      : (embeddings as { float?: unknown } | undefined)?.float
    if (!Array.isArray(vectors))
      throw new Error("Bedrock embedding response has no float vectors")
    return {
      id: this.generateId(),
      model: options.model,
      embeddings: vectors.map((vector, index) => ({
        vector: vector as number[],
        index,
      })),
    }
  }
}
