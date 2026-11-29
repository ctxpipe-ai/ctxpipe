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

it("uses the profile of the geography of the Region, else the global profile", () => {
  const modelIn = (region: string) => {
    vi.stubEnv("MODEL_PROVIDER", "bedrock")
    vi.stubEnv("MODEL_BEDROCK_AWS_REGION", region)
    return planeEmbeddingConfig().model
  }
  expect(modelIn("us-west-2")).toBe("us.cohere.embed-v4:0")
  expect(modelIn("eu-central-1")).toBe("eu.cohere.embed-v4:0")
  // Bedrock has no APAC or GovCloud profile of the model.
  expect(modelIn("ap-southeast-2")).toBe("global.cohere.embed-v4:0")
  expect(modelIn("ca-central-1")).toBe("global.cohere.embed-v4:0")
  vi.unstubAllEnvs()
})
