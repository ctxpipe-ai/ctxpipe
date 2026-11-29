import { expect, it } from "vitest"

import { madeUpPrivateKey } from "../../../test/made-up-key.js"
import {
  cohereEmbedAnswer,
  startFakeBedrockRuntime,
} from "../../test/bedrock-runtime.js"
import { handleBedrockEmbedding } from "./bedrockOpenAiProxy.js"

// The embeddings of the OpenAI-compatible Bedrock proxy. The AWS SDK of
// `embed()` sends InvokeModel over HTTP/2, and msw stops that request, so
// this file has no msw server: a local HTTP/2 server is the Bedrock
// endpoint (`startFakeBedrockRuntime`).

const env = { MODEL_BEDROCK_AWS_REGION: "us-east-1" } as never

it("sends no secret that is split over its inputs: they become one text", async () => {
  const pem = madeUpPrivateKey(2048)
  const fake = await startFakeBedrockRuntime((request) =>
    cohereEmbedAnswer(request.body, () => Array<number>(1536).fill(0.5)),
  )
  try {
    const response = await handleBedrockEmbedding(env, {
      model: "cohere.embed-v4",
      input: pem.split("\n"),
    })
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as {
      data: { embedding: number[] }[]
    }
    expect(data[0]?.embedding).toHaveLength(2000)
  } finally {
    await fake.close()
  }
  const sent = JSON.stringify(fake.requests.map((request) => request.body))
  expect(fake.requests).toHaveLength(1)
  for (const line of pem.split("\n").slice(1, -1))
    expect(sent).not.toContain(line)
  expect(sent).toContain("[REDACTED:betterleaks.private-key]")
})
