import { readFileSync } from "node:fs"
import http2 from "node:http2"
import type { AddressInfo } from "node:net"

import { HttpResponse, http, type JsonBodyType } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { imageTextModel, readImage } from "../../knowledge-plane/image-text.js"
import { embedQuery, embedTexts } from "../embeddings/textEmbeddings.js"

const server = useMswServer()

type Captured = { url: string; authorization: string | null; body: unknown }

// The requests that the clients of before CTX-1733 sent on hosted settings,
// for the inputs below. The fixture was recorded once from that code.
const before = JSON.parse(
  readFileSync(
    new URL(
      "../../knowledge-plane/fixtures/hosted-plane-requests-before-ctx-1733.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<"image" | "query" | "texts", Captured>

const image = { bytes: Buffer.from("a tiny png"), mimeType: "image/png" }
const chunks = [
  {
    text: "Rotate the key in the console.",
    documentTitle: "Deploy keys",
    chunkIndex: 0,
    chunkCount: 2,
  },
  {
    text: "Then restart the worker.",
    documentTitle: "Deploy keys",
    chunkIndex: 1,
    chunkCount: 2,
  },
]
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

/** Each request to `url`, and an answer of the OpenAI form. */
function capture(url: string, answer: (body: unknown) => JsonBodyType) {
  const requests: Captured[] = []
  server.use(
    http.post(url, async ({ request }) => {
      const body: unknown = await request.json()
      requests.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        body,
      })
      return HttpResponse.json(answer(body))
    }),
  )
  return requests
}

const embeddingsAnswer = (dimensions: number) => (body: unknown) => ({
  data: (body as { input: string[] }).input.map((_, index) => ({
    index,
    embedding: Array.from({ length: dimensions }, () => 0.5),
  })),
  usage: { prompt_tokens: 4, total_tokens: 4, cost: 0.0001 },
})
const chatAnswer = () => ({
  provider: "Azure",
  choices: [{ message: { content: JSON.stringify(reading) } }],
  usage: { cost: 0.004 },
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("hosted (OpenRouter) after CTX-1733", () => {
  beforeEach(() => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "hosted-key")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://openrouter.ai/api/v1")
    vi.stubEnv("MODEL_PROVIDER_ALLOWLIST", "azure,typesafe")
    vi.stubEnv("MODEL_VISION_NAME", "")
  })

  it("sends the same embedding requests as before", async () => {
    const requests = capture(
      "https://openrouter.ai/api/v1/embeddings",
      embeddingsAnswer(1024),
    )

    await embedQuery("How do I rotate the deploy key?")
    await embedTexts(chunks)

    expect(requests).toEqual([before.query, before.texts])
  })

  it("sends the image request of before, with the fields that chat() adds", async () => {
    const requests = capture(
      "https://openrouter.ai/api/v1/chat/completions",
      chatAnswer,
    )

    const result = await readImage(image, { model: imageTextModel() })

    expect(result).toEqual({ reading, provider: "Azure", costUsd: 0.004 })
    const old = before.image.body as {
      messages: [unknown, { content: [{ image_url: object }] }]
      response_format: { json_schema: { schema: object } }
    }
    const { $schema: _, ...schema } = old.response_format.json_schema
      .schema as {
      $schema?: string
    }
    // The four fields of chat(): one non-streaming request, the name of its
    // schema, the image detail of the adapter, and no `$schema` key.
    expect(requests).toEqual([
      {
        ...before.image,
        body: {
          ...old,
          messages: [
            old.messages[0],
            {
              ...old.messages[1],
              content: [
                {
                  ...old.messages[1].content[0],
                  image_url: {
                    ...old.messages[1].content[0].image_url,
                    detail: "auto",
                  },
                },
              ],
            },
          ],
          response_format: {
            ...old.response_format,
            json_schema: {
              ...old.response_format.json_schema,
              name: "structured_output",
              schema,
            },
          },
          stream: false,
        },
      },
    ])
  })
})

describe("an OpenAI-compatible model provider", () => {
  beforeEach(() => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "openai-key")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://api.openai.test/v1")
    vi.stubEnv("MODEL_VISION_NAME", "")
  })

  it("embeds with text-embedding-3-large and sends no OpenRouter field", async () => {
    const requests = capture(
      "https://api.openai.test/v1/embeddings",
      embeddingsAnswer(1024),
    )

    expect(await embedQuery("Is the sky blue?")).toHaveLength(1024)

    expect(requests).toEqual([
      {
        url: "https://api.openai.test/v1/embeddings",
        authorization: "Bearer openai-key",
        body: {
          model: "text-embedding-3-large",
          input: ["Is the sky blue?"],
          dimensions: 1024,
          encoding_format: "float",
        },
      },
    ])
  })

  it("keeps the vectors of a compatible server that sends no usage", async () => {
    capture("https://api.openai.test/v1/embeddings", (body) => ({
      data: (body as { input: string[] }).input.map((_, index) => ({
        index,
        embedding: Array.from({ length: 1024 }, () => 0.5),
      })),
    }))

    expect(await embedQuery("Is the sky blue?")).toHaveLength(1024)
  })

  it("reads an image with GPT-6.1 Terra and sends no OpenRouter field", async () => {
    const requests = capture(
      "https://api.openai.test/v1/chat/completions",
      chatAnswer,
    )

    const result = await readImage(image, { model: imageTextModel() })

    expect(result.reading).toEqual(reading)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ model: "gpt-6.1-terra" })
    expect(requests[0]?.body).not.toHaveProperty("provider")
  })
})

describe("a Bedrock model provider", () => {
  const runtime = "https://bedrock-runtime.us-east-1.amazonaws.com"
  beforeEach(() => {
    vi.stubEnv("MODEL_PROVIDER", "bedrock")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "")
    vi.stubEnv("MODEL_BEDROCK_AWS_REGION", "us-east-1")
    vi.stubEnv("MODEL_VISION_NAME", "")
    // No Bedrock API key: the AWS SDK takes a defined (also an empty)
    // AWS_BEARER_TOKEN_BEDROCK as bearer auth.
    vi.stubEnv("BEDROCK_API_KEY", undefined)
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined)
    // The default AWS chain reads these, as from an ECS task role.
    vi.stubEnv("AWS_ACCESS_KEY_ID", "fixture-access")
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret")
  })

  it("embeds with Titan Text Embeddings V2 at 1024 dimensions, signed with SigV4", async () => {
    // The AWS SDK sends InvokeModel over HTTP/2, which msw does not see. A
    // local HTTP/2 server takes it, at the endpoint setting of the SDK.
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
    expect(requests[0]?.url).toBe(
      "/model/amazon.titan-embed-text-v2%3A0/invoke",
    )
    expect(requests[0]?.body).toEqual({
      inputText: "Is the sky blue?",
      dimensions: 1024,
      normalize: true,
    })
    expect(requests[0]?.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=fixture-access\/\d+\/us-east-1\/bedrock\/aws4_request/,
    )
  })

  it("reads an image with GPT-6.1 Terra on the OpenAI-compatible Bedrock endpoint, signed with SigV4", async () => {
    const requests = capture(
      `${runtime}/openai/v1/chat/completions`,
      chatAnswer,
    )

    const result = await readImage(image, { model: imageTextModel() })

    expect(result.reading).toEqual(reading)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({
      model: "global.openai.gpt-6.1-terra",
      stream: false,
    })
    expect(requests[0]?.body).not.toHaveProperty("provider")
    expect(requests[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /)
  })

  it("refuses Bedrock with no AWS region, and sends nothing", async () => {
    vi.stubEnv("MODEL_BEDROCK_AWS_REGION", "")
    vi.stubEnv("AWS_REGION", "")
    vi.stubEnv("AWS_DEFAULT_REGION", "")

    await expect(readImage(image, { model: "m" })).rejects.toMatchObject({
      kind: "config",
    })
    await expect(embedQuery("Is the sky blue?")).rejects.toThrow(
      "bedrock with an AWS region",
    )
  })
})
