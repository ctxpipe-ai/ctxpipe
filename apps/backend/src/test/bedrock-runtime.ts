import http2 from "node:http2"
import type { AddressInfo } from "node:net"

import { vi } from "vitest"

/** One InvokeModel request that the fake Bedrock Runtime got. */
export type BedrockRequest = {
  /** The path, for example `/model/us.cohere.embed-v4%3A0/invoke`. */
  url: string
  authorization: string
  body: unknown
}

/** The answer of the fake: a JSON body, or a ThrottlingException. */
export type BedrockAnswer = { body: unknown } | "throttle"

/**
 * A local HTTP/2 server as the Bedrock Runtime endpoint. The AWS SDK sends
 * InvokeModel over HTTP/2, and msw stops that request, so a test of a
 * Bedrock call needs a real server. This stubs the env of a Bedrock install
 * with SigV4 credentials of the default AWS chain (as from an ECS task
 * role) and the endpoint of the AWS SDK. `answer` gives the answer of each
 * request. `close` stops the server and removes the env stubs.
 */
export async function startFakeBedrockRuntime(
  answer: (request: BedrockRequest) => BedrockAnswer,
  region = "us-east-1",
): Promise<{ requests: BedrockRequest[]; close: () => Promise<void> }> {
  const requests: BedrockRequest[] = []
  const server = http2.createServer((request, response) => {
    let text = ""
    request.on("data", (part: Buffer) => {
      text += part.toString("utf8")
    })
    request.on("end", () => {
      const captured = {
        url: request.url,
        authorization: String(request.headers.authorization ?? ""),
        body: JSON.parse(text) as unknown,
      }
      requests.push(captured)
      const result = answer(captured)
      response.setHeader("content-type", "application/json")
      if (result === "throttle") {
        response.statusCode = 429
        response.setHeader("x-amzn-errortype", "ThrottlingException")
        response.end(
          JSON.stringify({
            message: "Too many requests, please wait before trying again.",
          }),
        )
        return
      }
      response.end(JSON.stringify(result.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  vi.stubEnv("MODEL_PROVIDER", "bedrock")
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "")
  vi.stubEnv("MODEL_BEDROCK_AWS_REGION", region)
  // No Bedrock API key: the AWS SDK takes a defined (also an empty)
  // AWS_BEARER_TOKEN_BEDROCK as bearer auth.
  vi.stubEnv("BEDROCK_API_KEY", undefined)
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined)
  vi.stubEnv("AWS_ACCESS_KEY_ID", "fixture-access")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret")
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", `http://127.0.0.1:${port}`)
  return {
    requests,
    close: async () => {
      vi.unstubAllEnvs()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** The answer of Cohere Embed v4 to `body`: one vector of each text. */
export function cohereEmbedAnswer(
  body: unknown,
  vectorOf: (text: string) => number[],
): BedrockAnswer {
  const { texts } = body as { texts: string[] }
  return {
    body: {
      id: "fixture",
      texts,
      embeddings: { float: texts.map(vectorOf) },
      response_type: "embeddings_by_type",
    },
  }
}
