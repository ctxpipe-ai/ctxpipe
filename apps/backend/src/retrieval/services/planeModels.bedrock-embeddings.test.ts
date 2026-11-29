import { afterEach, expect, it, vi } from "vitest"

import {
  type BedrockRequest,
  cohereEmbedAnswer,
  startFakeBedrockRuntime,
} from "../../test/bedrock-runtime.js"
import {
  embedQuery,
  embedTexts,
  planeEmbeddingConfig,
} from "../embeddings/textEmbeddings.js"

// The plane embeddings on Bedrock (CTX-1733, CTX-1785): Cohere Embed v4 at
// 1024 dimensions, with up to 96 texts in one call. A local HTTP/2 server is
// the Bedrock endpoint (`startFakeBedrockRuntime`).

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

const vector = () => Array.from({ length: 1024 }, () => 0.5)

it("embeds a question as a search query with the geographic profile of the Region, signed with SigV4", async () => {
  const fake = await startFakeBedrockRuntime((request) =>
    cohereEmbedAnswer(request.body, vector),
  )
  close = fake.close

  expect(await embedQuery("Is the sky blue?")).toHaveLength(1024)

  expect(fake.requests).toHaveLength(1)
  expect(fake.requests[0]?.url).toBe("/model/us.cohere.embed-v4%3A0/invoke")
  expect(fake.requests[0]?.body).toEqual({
    texts: ["Is the sky blue?"],
    input_type: "search_query",
    embedding_types: ["float"],
    output_dimension: 1024,
  })
  expect(fake.requests[0]?.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=fixture-access\/\d+\/us-east-1\/bedrock\/aws4_request/,
  )
})

it("embeds 200 chunks as documents in three calls of at most 96 texts, and keeps the input order", async () => {
  const fake = await startFakeBedrockRuntime((request) =>
    // Each vector holds the number of its chunk, so the order shows.
    cohereEmbedAnswer(request.body, (text) => {
      const chunk = Number(/chunk (\d+)/.exec(text)?.[1])
      return Array.from({ length: 1024 }, () => chunk)
    }),
  )
  close = fake.close
  const inputs = Array.from({ length: 200 }, (_, chunk) => ({
    text: `chunk ${chunk}`,
    documentTitle: "Notes",
    chunkIndex: chunk,
    chunkCount: 200,
  }))

  const vectors = await embedTexts(inputs)

  expect(vectors.map((row) => row[0])).toEqual(inputs.map((_, i) => i))
  const bodies = fake.requests.map(
    (request) => request.body as { texts: string[]; input_type: string },
  )
  expect(bodies.map((body) => body.texts.length).sort()).toEqual([8, 96, 96])
  expect(new Set(bodies.map((body) => body.input_type))).toEqual(
    new Set(["search_document"]),
  )
})

it("sends a throttled batch again at the next turn of the pacer", async () => {
  let calls = 0
  const fake = await startFakeBedrockRuntime((request) =>
    ++calls === 1 ? "throttle" : cohereEmbedAnswer(request.body, vector),
  )
  close = fake.close
  const input = {
    text: "The queue",
    documentTitle: "Notes",
    chunkIndex: 0,
    chunkCount: 1,
  }

  expect(await embedTexts([input])).toHaveLength(1)
  // One attempt for each call of the AWS SDK: the pacer saw the throttle
  // and sent the batch again.
  expect(fake.requests.map((request: BedrockRequest) => request.url)).toEqual([
    "/model/us.cohere.embed-v4%3A0/invoke",
    "/model/us.cohere.embed-v4%3A0/invoke",
  ])
})

it("uses the profile of the geography of the Region in the US and the EU, else Titan in the Region", () => {
  const modelIn = (region: string) => {
    vi.stubEnv("MODEL_PROVIDER", "bedrock")
    vi.stubEnv("MODEL_BEDROCK_AWS_REGION", region)
    const { model, maxBatchInputs } = planeEmbeddingConfig()
    return `${model} ${maxBatchInputs}`
  }
  expect(modelIn("us-west-2")).toBe("us.cohere.embed-v4:0 96")
  expect(modelIn("eu-central-1")).toBe("eu.cohere.embed-v4:0 96")
  // Bedrock has no other geographic profile of Cohere Embed v4, and the
  // global one can process the text in any commercial Region.
  expect(modelIn("ap-southeast-2")).toBe("amazon.titan-embed-text-v2:0 1")
  expect(modelIn("ca-central-1")).toBe("amazon.titan-embed-text-v2:0 1")
  expect(modelIn("us-gov-west-1")).toBe("amazon.titan-embed-text-v2:0 1")
  vi.unstubAllEnvs()
})

it("embeds with Titan Text Embeddings V2 in a Region outside the US and the EU, one text in each call", async () => {
  const fake = await startFakeBedrockRuntime(
    () => ({ body: { embedding: vector(), inputTextTokenCount: 5 } }),
    "ap-southeast-2",
  )
  close = fake.close

  expect(await embedQuery("Is the sky blue?")).toHaveLength(1024)

  expect(fake.requests.map((request) => request.url)).toEqual([
    "/model/amazon.titan-embed-text-v2%3A0/invoke",
  ])
  expect(fake.requests[0]?.body).toEqual({
    inputText: "Is the sky blue?",
    dimensions: 1024,
    normalize: true,
  })
})
