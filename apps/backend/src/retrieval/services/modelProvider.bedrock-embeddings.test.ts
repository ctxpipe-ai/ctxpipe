import { afterEach, expect, it, vi } from "vitest"

import {
  cohereEmbedAnswer,
  startFakeBedrockRuntime,
} from "../../test/bedrock-runtime.js"
import { generateEmbedding, generateEmbeddings } from "./modelProvider.js"

// The embeddings of the old knowledge store on Bedrock (CTX-1785): the
// Cohere model of `MODEL_EMBEDDING_NAME`, with up to 96 texts in one call,
// and paced. A local HTTP/2 server is the Bedrock endpoint
// (`startFakeBedrockRuntime`).

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

/** A Cohere Embed v4 vector whose values hold the number of its text. */
const vectorOf = (text: string) =>
  Array.from({ length: 1536 }, () => Number(/text (\d+)/.exec(text)?.[1]))

it("embeds 100 texts in two calls of at most 96 texts, in the input order, with zeros up to 2000 dimensions", async () => {
  const fake = await startFakeBedrockRuntime((request) =>
    cohereEmbedAnswer(request.body, vectorOf),
  )
  close = fake.close
  vi.stubEnv("MODEL_EMBEDDING_NAME", "cohere.embed-v4:0")
  const texts = Array.from({ length: 100 }, (_, i) => `text ${i}`)

  const vectors = await generateEmbeddings(texts)

  expect(vectors.map((vector) => vector[0])).toEqual(texts.map((_, i) => i))
  expect(vectors.every((vector) => vector.length === 2000)).toBe(true)
  expect(vectors[7]?.slice(1535, 1537)).toEqual([7, 0])
  expect(fake.requests.map((request) => request.url)).toEqual([
    "/model/cohere.embed-v4%3A0/invoke",
    "/model/cohere.embed-v4%3A0/invoke",
  ])
  expect(fake.requests.map((request) => request.body)).toEqual([
    {
      texts: texts.slice(0, 96),
      input_type: "search_document",
      embedding_types: ["float"],
      output_dimension: 1536,
    },
    {
      texts: texts.slice(96),
      input_type: "search_document",
      embedding_types: ["float"],
      output_dimension: 1536,
    },
  ])
  expect(fake.requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /)
})

it("sends a throttled batch again at the next turn of the pacer, with one attempt for each call of the AWS SDK", async () => {
  let calls = 0
  const fake = await startFakeBedrockRuntime((request) =>
    ++calls <= 3 ? "throttle" : cohereEmbedAnswer(request.body, vectorOf),
  )
  close = fake.close
  vi.stubEnv("MODEL_EMBEDDING_NAME", "global.cohere.embed-v4:0")

  const vectors = await generateEmbeddings(["text 1", "text 2"])

  expect(vectors.map((vector) => vector[0])).toEqual([1, 2])
  // Three throttles, then the answer: the AWS SDK alone would give up after
  // its three attempts.
  expect(fake.requests).toHaveLength(4)
  expect(
    new Set(fake.requests.map((request) => JSON.stringify(request.body))).size,
  ).toBe(1)
})

it("embeds a search question as a query with no pacing, and keeps the inference profile of the model", async () => {
  const fake = await startFakeBedrockRuntime((request) =>
    cohereEmbedAnswer(request.body, vectorOf),
  )
  close = fake.close
  vi.stubEnv("MODEL_EMBEDDING_NAME", "global.cohere.embed-v4:0")

  expect(await generateEmbedding("text 3")).toHaveLength(2000)
  expect(fake.requests.map((request) => request.url)).toEqual([
    "/model/global.cohere.embed-v4%3A0/invoke",
  ])
  expect(fake.requests[0]?.body).toMatchObject({ input_type: "search_query" })
})
