import net, { type AddressInfo } from "node:net"

import { afterEach, expect, it, vi } from "vitest"

import { imageTextModel, readImage } from "../../knowledge-plane/image-text.js"
import { startFakeBedrockRuntime } from "../../test/bedrock-runtime.js"

// The default image model of Bedrock in the US and the EU is Nova 2 Lite.
// The OpenAI-compatible endpoint of Bedrock serves only OpenAI models, so
// Nova answers through Converse. The AWS SDK sends Converse over HTTP/2, so a
// local HTTP/2 server is the Bedrock endpoint (`startFakeBedrockRuntime`).

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

const reading = {
  description: "A box.",
  text: "",
  diagram: {
    kind: "none",
    direction: "TB",
    groups: [],
    nodes: [],
    edges: [],
    participants: [],
    messages: [],
  },
}

it("reads an image with Nova 2 Lite through Converse, with the schema as a forced tool, signed with SigV4", async () => {
  const fake = await startFakeBedrockRuntime(() => ({
    body: {
      output: {
        message: {
          role: "assistant",
          content: [
            {
              toolUse: {
                toolUseId: "tooluse_1",
                name: "structured_output",
                input: reading,
              },
            },
          ],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280 },
      metrics: { latencyMs: 900 },
    },
  }))
  close = fake.close
  vi.stubEnv("MODEL_VISION_NAME", "")

  const bytes = Buffer.from("a tiny png")
  const model = imageTextModel()
  const result = await readImage({ bytes, mimeType: "image/png" }, { model })

  expect(model).toBe("us.amazon.nova-2-lite-v1:0")
  expect(result.reading).toEqual(reading)
  expect(fake.requests).toHaveLength(1)
  const [request] = fake.requests
  expect(request?.url).toBe("/model/us.amazon.nova-2-lite-v1%3A0/converse")
  expect(request?.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=fixture-access\/\d+\/us-east-1\/bedrock\/aws4_request/,
  )
  const body = request?.body as {
    messages: Array<{ content: Array<Record<string, unknown>> }>
    toolConfig: { toolChoice: unknown; tools: Array<{ toolSpec: unknown }> }
  }
  expect(body.toolConfig.toolChoice).toEqual({
    tool: { name: "structured_output" },
  })
  expect(body.messages.flatMap((message) => message.content)).toContainEqual({
    image: { format: "png", source: { bytes: bytes.toString("base64") } },
  })
})

it("retries a Converse call that cannot connect, then fails as a network error", async () => {
  const fake = await startFakeBedrockRuntime(() => ({ body: {} }))
  close = fake.close
  // A port that no server listens on: each connection is refused.
  const free = net.createServer()
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve))
  const { port } = free.address() as AddressInfo
  await new Promise((resolve) => free.close(resolve))
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", `http://127.0.0.1:${port}`)
  vi.stubEnv("MODEL_VISION_NAME", "")

  await expect(
    readImage(
      { bytes: Buffer.from("a tiny png"), mimeType: "image/png" },
      { model: imageTextModel(), backoffMs: 1 },
    ),
  ).rejects.toMatchObject({ name: "VisionError", kind: "network" })
})
