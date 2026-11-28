import http2 from "node:http2"
import type { AddressInfo } from "node:net"

import { afterEach, expect, it, vi } from "vitest"

import { embedQuery } from "../embeddings/textEmbeddings.js"

// The plane embeddings on Bedrock (CTX-1733). The AWS SDK sends InvokeModel
// over HTTP/2, and msw stops that request, so this file has no msw server:
// a local HTTP/2 server is the Bedrock endpoint.

type Captured = { url: string; authorization: string | null; body: unknown }

afterEach(() => {
  vi.unstubAllEnvs()
})

it("embeds with Titan Text Embeddings V2 at 1024 dimensions, signed with SigV4", async () => {
  vi.stubEnv("MODEL_PROVIDER", "bedrock")
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "")
  vi.stubEnv("MODEL_BEDROCK_AWS_REGION", "us-east-1")
  // No Bedrock API key: the AWS SDK takes a defined (also an empty)
  // AWS_BEARER_TOKEN_BEDROCK as bearer auth.
  vi.stubEnv("BEDROCK_API_KEY", undefined)
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined)
  // The default AWS chain reads these, as from an ECS task role.
  vi.stubEnv("AWS_ACCESS_KEY_ID", "fixture-access")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret")
  // A local HTTP/2 server takes the InvokeModel request, at the endpoint
  // setting of the AWS SDK.
  const requests: Captured[] = []
  const runtimeServer = http2.createServer((request, response) => {
    let text = ""
    request.on("data", (part: Buffer) => {
      text += part.toString("utf8")
    })
    request.on("end", () => {
      requests.push({
        url: request.url,
        authorization: String(request.headers.authorization ?? ""),
        body: JSON.parse(text) as unknown,
      })
      response.setHeader("content-type", "application/json")
      response.end(
        JSON.stringify({
          embedding: Array.from({ length: 1024 }, () => 0.5),
          inputTextTokenCount: 5,
        }),
      )
    })
  })
  await new Promise<void>((resolve) =>
    runtimeServer.listen(0, "127.0.0.1", resolve),
  )
  const { port } = runtimeServer.address() as AddressInfo
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", `http://127.0.0.1:${port}`)
  try {
    expect(await embedQuery("Is the sky blue?")).toHaveLength(1024)
  } finally {
    await new Promise((resolve) => runtimeServer.close(resolve))
  }

  expect(requests).toHaveLength(1)
  expect(requests[0]?.url).toBe("/model/amazon.titan-embed-text-v2%3A0/invoke")
  expect(requests[0]?.body).toEqual({
    inputText: "Is the sky blue?",
    dimensions: 1024,
    normalize: true,
  })
  expect(requests[0]?.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=fixture-access\/\d+\/us-east-1\/bedrock\/aws4_request/,
  )
})
