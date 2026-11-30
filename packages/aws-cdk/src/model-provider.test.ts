import * as cdk from "aws-cdk-lib"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { describe, expect, it } from "vitest"

import {
  buildModelContainerConfig,
  resolveModelProvider,
  validateModelProvider,
} from "./model-provider"
import type { CtxPipeModelProviderProps } from "./types"

function openAiLike(
  overrides: Partial<
    Extract<CtxPipeModelProviderProps, { kind?: "openai-like" }>
  > = {},
): CtxPipeModelProviderProps {
  return {
    baseUrl: "https://api.openai.com/v1",
    apiKey: cdk.SecretValue.unsafePlainText("sk-test"),
    models: { fast: "gpt-4o-mini" },
    ...overrides,
  }
}

function bedrock(
  overrides: Partial<
    Extract<CtxPipeModelProviderProps, { kind: "bedrock" }>
  > = {},
): CtxPipeModelProviderProps {
  return {
    kind: "bedrock",
    models: { fast: "anthropic.claude-sonnet-4-20250514-v1:0" },
    ...overrides,
  }
}

describe("resolveModelProvider", () => {
  it("cascades fast → medium → high tiers", () => {
    const resolved = resolveModelProvider(
      openAiLike({
        models: {
          fast: "fast-model",
          medium: "medium-model",
          high: "high-model",
        },
      }),
      "us-east-1",
    )

    expect(resolved.fastModel).toBe("fast-model")
    expect(resolved.mediumModel).toBe("medium-model")
    expect(resolved.highModel).toBe("high-model")
  })

  it("falls back medium to fast and high to medium", () => {
    const onlyFast = resolveModelProvider(
      openAiLike({ models: { fast: "only-fast" } }),
      "us-east-1",
    )
    expect(onlyFast.fastModel).toBe("only-fast")
    expect(onlyFast.mediumModel).toBe("only-fast")
    expect(onlyFast.highModel).toBe("only-fast")

    const fastAndMedium = resolveModelProvider(
      openAiLike({
        models: { fast: "f", medium: "m" },
      }),
      "us-east-1",
    )
    expect(fastAndMedium.fastModel).toBe("f")
    expect(fastAndMedium.mediumModel).toBe("m")
    expect(fastAndMedium.highModel).toBe("m")
  })

  it("applies Bedrock defaults (region, embedding model, IAM policy)", () => {
    const stackRegion = "eu-west-1"
    const resolved = resolveModelProvider(bedrock(), stackRegion)

    expect(resolved.kind).toBe("bedrock")
    expect(resolved.provider).toBe("bedrock")
    expect(resolved.baseUrl).toBeUndefined()
    expect(resolved.region).toBe(stackRegion)
    expect(resolved.embeddingModel).toBe("eu.cohere.embed-v4:0")
    expect(resolved.visionModel).toBe("eu.amazon.nova-2-lite-v1:0")
    expect(resolved.taskRolePolicy).toBeDefined()
    expect(resolved.taskRolePolicy?.actions).toEqual(
      expect.arrayContaining([
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
      ]),
    )
    expect(resolved.taskRolePolicy?.actions).not.toContain(
      "bedrock:CallWithBearerToken",
    )
  })

  it("uses explicit Bedrock region when provided", () => {
    const resolved = resolveModelProvider(
      bedrock({ region: "ap-southeast-2" }),
      "us-east-1",
    )

    expect(resolved.region).toBe("ap-southeast-2")
    expect(resolved.baseUrl).toBeUndefined()
  })
})

describe("validateModelProvider", () => {
  it("rejects openai-like without baseUrl", () => {
    expect(() =>
      validateModelProvider({
        baseUrl: "  ",
        apiKey: cdk.SecretValue.unsafePlainText("k"),
        models: { fast: "m" },
      }),
    ).toThrow(/baseUrl/i)
  })

  it("rejects openai-like without models.fast", () => {
    expect(() =>
      validateModelProvider({
        baseUrl: "https://example.com/v1",
        apiKey: cdk.SecretValue.unsafePlainText("k"),
        models: { fast: "  " },
      }),
    ).toThrow(/models\.fast/i)
  })

  it("rejects bedrock with non-cohere embedding model", () => {
    expect(() =>
      validateModelProvider({
        kind: "bedrock",
        models: {
          fast: "anthropic.claude-sonnet-4-20250514-v1:0",
          embedding: "anthropic.claude-sonnet-4-20250514-v1:0",
        },
      }),
    ).toThrow(/cohere/i)
  })

  it("accepts bedrock cohere embedding inference-profile ids", () => {
    expect(() =>
      validateModelProvider({
        kind: "bedrock",
        models: {
          fast: "anthropic.claude-sonnet-4-20250514-v1:0",
          embedding: "global.cohere.embed-v4:0",
        },
      }),
    ).not.toThrow()
  })
})

describe("buildModelContainerConfig", () => {
  it("builds openai-like env and secrets including MODEL_PROVIDER_API_KEY", () => {
    const app = new cdk.App()
    const stack = new cdk.Stack(app, "TestStack")
    const secret = new secretsmanager.Secret(stack, "ModelSecret", {
      secretObjectValue: {
        API_KEY: cdk.SecretValue.unsafePlainText("sk-test"),
      },
    })

    const resolved = resolveModelProvider(
      openAiLike({
        models: {
          fast: "fast",
          medium: "medium",
          high: "high",
          embedding: "text-embedding-3-large",
          vision: "openai/gpt-6.1-terra",
        },
      }),
      "us-east-1",
    )

    const { environment, secrets } = buildModelContainerConfig({
      ...resolved,
      consumerApiKeyBinding: { secret, field: "API_KEY" },
    })

    expect(environment).toEqual({
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "https://api.openai.com/v1",
      MODEL_FAST_NAME: "fast",
      MODEL_MEDIUM_NAME: "medium",
      MODEL_HIGH_NAME: "high",
      MODEL_EMBEDDING_NAME: "text-embedding-3-large",
      MODEL_VISION_NAME: "openai/gpt-6.1-terra",
    })
    expect(Object.keys(secrets)).toEqual(["MODEL_PROVIDER_API_KEY"])
  })

  it("omits MODEL_PROVIDER_API_KEY and Mantle URL for bedrock", () => {
    const resolved = resolveModelProvider(bedrock(), "us-west-2")
    const { environment, secrets } = buildModelContainerConfig(resolved)

    expect(environment.MODEL_PROVIDER).toBe("bedrock")
    expect(environment.MODEL_PROVIDER_URL).toBeUndefined()
    expect(environment.MODEL_BEDROCK_AWS_REGION).toBe("us-west-2")
    expect(environment.MODEL_EMBEDDING_NAME).toBe("us.cohere.embed-v4:0")
    expect(environment.MODEL_VISION_NAME).toBe("us.amazon.nova-2-lite-v1:0")
    expect(secrets).not.toHaveProperty("MODEL_PROVIDER_API_KEY")
    expect(Object.keys(secrets)).toEqual([])
  })

  it("uses default bedrock embedding model when embedding is empty", () => {
    const resolved = resolveModelProvider(
      bedrock({
        models: {
          fast: "anthropic.claude-sonnet-4-20250514-v1:0",
          embedding: "   ",
        },
      }),
      "us-west-2",
    )

    expect(resolved.embeddingModel).toBe("us.cohere.embed-v4:0")
  })

  it("uses the models that a new account can call when bedrock sets none", () => {
    for (const models of [undefined, { fast: "  " }]) {
      const resolved = resolveModelProvider(
        { kind: "bedrock", models },
        "us-east-1",
      )

      expect(resolved).toMatchObject({
        fastModel: "openai.gpt-oss-120b-1:0",
        mediumModel: "openai.gpt-oss-120b-1:0",
        highModel: "openai.gpt-oss-120b-1:0",
        embeddingModel: "us.cohere.embed-v4:0",
        visionModel: "us.amazon.nova-2-lite-v1:0",
      })
    }
  })

  it("keeps GPT-6.1 Terra and the plain Cohere id outside the US and the EU", () => {
    const resolved = resolveModelProvider(bedrock(), "ap-southeast-2")

    expect(resolved.embeddingModel).toBe("cohere.embed-v4:0")
    expect(resolved.visionModel).toBe("apac.openai.gpt-6.1-terra")
  })

  it("sets no vision model and no profile for a stack with no Region", () => {
    const stack = new cdk.Stack()
    const resolved = resolveModelProvider(bedrock(), stack.region)

    expect(resolved.embeddingModel).toBe("cohere.embed-v4:0")
    expect(resolved.visionModel).toBeUndefined()
  })
})
