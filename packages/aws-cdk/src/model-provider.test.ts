import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import {
  knowledgePlaneSettingsProblem,
  missingModelSettings,
} from "./internal/knowledge-plane-settings"
import {
  buildModelContainerConfig,
  resolveModelProvider,
  validateModelProvider,
} from "./model-provider"
import {
  backendEnvironment,
  TEST_DECISION_MODEL,
  testDomain,
} from "./test-fixtures"
import type { CtxPipeModelProviderProps, CtxPipeProps } from "./types"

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
    // The backend picks the image model.
    expect(resolved.visionModel).toBeUndefined()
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

  it("rejects openai-like with no models, and names models.fast", () => {
    expect(() =>
      validateModelProvider(
        openAiLike({ models: undefined as unknown as { fast: string } }),
      ),
    ).toThrow(/models\.fast/)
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
    expect(environment).not.toHaveProperty("MODEL_VISION_NAME")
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
      })
    }
  })

  it("keeps the plain Cohere id outside the US and the EU", () => {
    expect(
      resolveModelProvider(bedrock(), "ap-southeast-2").embeddingModel,
    ).toBe("cohere.embed-v4:0")
  })
})

describe("the knowledge plane check at synth", () => {
  const openRouter = {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: cdk.SecretValue.unsafePlainText("model-key"),
    models: { fast: "openai/gpt-6-luna" },
  }
  const openAi = { ...openRouter, baseUrl: "https://api.openai.com/v1" }

  /** The backend env of a stack with these model settings. */
  function synth(
    props: Pick<CtxPipeProps, "modelProvider" | "decisionModel">,
  ): Record<string, unknown> {
    const app = new cdk.App()
    const stack = new cdk.Stack(app, "Stack", {
      env: { account: "123456789012", region: "us-east-1" },
    })
    new CtxPipe(stack, "CtxPipe", {
      customDomain: testDomain(stack),
      ...props,
    })
    return backendEnvironment(Template.fromStack(stack))
  }

  it.each<[string, Pick<CtxPipeProps, "modelProvider" | "decisionModel">]>([
    ["openai-like on OpenRouter, with Jev", { modelProvider: openRouter }],
    [
      "openai-like on another API, with a decision model",
      { modelProvider: openAi, decisionModel: TEST_DECISION_MODEL },
    ],
    [
      "bedrock, with a decision model",
      {
        modelProvider: { kind: "bedrock" },
        decisionModel: TEST_DECISION_MODEL,
      },
    ],
  ])("synthesizes %s", { timeout: 30_000 }, (_, props) => {
    expect(() => synth(props)).not.toThrow()
  })

  it("gives the provider allowlist to the backend", { timeout: 30_000 }, () => {
    const environment = synth({
      modelProvider: {
        ...openRouter,
        providerAllowlist: ["azure", "amazon-bedrock", "typesafe"],
      },
    })

    expect(environment.MODEL_PROVIDER_ALLOWLIST).toBe(
      "azure,amazon-bedrock,typesafe",
    )
  })

  it(
    "takes a base URL that comes at deploy, with a decision model",
    { timeout: 30_000 },
    () => {
      // For example a model gateway of another stack.
      const environment = synth({
        modelProvider: {
          ...openAi,
          baseUrl: `https://${cdk.Fn.importValue("GatewayHost")}/v1`,
        },
        decisionModel: TEST_DECISION_MODEL,
      })

      expect(environment.MODEL_PROVIDER_URL).toMatchObject({
        "Fn::Join": expect.anything(),
      })
    },
  )

  it.each<
    [string, Pick<CtxPipeProps, "modelProvider" | "decisionModel">, RegExp]
  >([
    [
      "bedrock with no decision model",
      { modelProvider: { kind: "bedrock" } },
      /knowledge plane.*set decisionModel/s,
    ],
    [
      "openai-like on another API with no decision model",
      { modelProvider: openAi },
      /knowledge plane.*set decisionModel/s,
    ],
    [
      "an allowlist without the provider of Jev, with Jev",
      { modelProvider: { ...openRouter, providerAllowlist: ["azure"] } },
      /knowledge plane.*"typesafe".*providerAllowlist/s,
    ],
    [
      "an allowlist on another API",
      {
        modelProvider: { ...openAi, providerAllowlist: ["azure"] },
        decisionModel: TEST_DECISION_MODEL,
      },
      /providerAllowlist.*openrouter\.ai/s,
    ],
    [
      "an allowlist entry that is not a provider slug",
      { modelProvider: { ...openRouter, providerAllowlist: ["typesafe", ""] } },
      /providerAllowlist must hold OpenRouter provider slugs.*""/s,
    ],
    [
      "an empty allowlist",
      { modelProvider: { ...openRouter, providerAllowlist: [] } },
      /providerAllowlist must hold at least one OpenRouter provider/,
    ],
    [
      "an allowlist entry with capitals",
      { modelProvider: { ...openRouter, providerAllowlist: ["Azure"] } },
      /providerAllowlist must hold OpenRouter provider slugs.*"Azure"/s,
    ],
    [
      "a base URL that is not HTTP(S), also on openrouter.ai",
      {
        modelProvider: {
          ...openRouter,
          baseUrl: "ftp://openrouter.ai/api/v1",
          providerAllowlist: ["typesafe"],
        },
      },
      /knowledge plane \(bad-url\).*modelProvider\.baseUrl/s,
    ],
    [
      "a base URL that is not a URL",
      { modelProvider: { ...openRouter, baseUrl: "openrouter" } },
      /knowledge plane.*modelProvider\.baseUrl/s,
    ],
  ])("rejects %s", { timeout: 30_000 }, (_, props, message) => {
    expect(() => synth(props)).toThrow(message)
  })

  it(
    "synthesizes an allowlist without Jev when another model decides",
    { timeout: 30_000 },
    () => {
      expect(() =>
        synth({
          modelProvider: { ...openRouter, providerAllowlist: ["azure"] },
          decisionModel: TEST_DECISION_MODEL,
        }),
      ).not.toThrow()
    },
  )
})

// CTX-2079: ctxpipe uses OpenRouter for its hosted service, and it does not
// push OpenRouter to self-hosters.
describe("no self-host default points at OpenRouter", () => {
  it("names the model settings of an env with none", () => {
    expect(missingModelSettings({})).toEqual(["MODEL_PROVIDER"])
    expect(knowledgePlaneSettingsProblem({})).toBe("no-provider")
    expect(
      missingModelSettings({
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_API_KEY: "key",
      }),
    ).toEqual(["MODEL_PROVIDER_URL", "MODEL_FAST_NAME"])
    expect(
      knowledgePlaneSettingsProblem({
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_API_KEY: "key",
      }),
    ).toBe("bad-url")
  })

  it("keeps the defaults of a provider that the settings choose", () => {
    expect(missingModelSettings({ MODEL_PROVIDER: "openrouter" })).toEqual([])
    expect(missingModelSettings({ MODEL_PROVIDER: "bedrock" })).toEqual([])
    expect(
      knowledgePlaneSettingsProblem({
        MODEL_PROVIDER: "openrouter",
        MODEL_PROVIDER_API_KEY: "key",
      }),
    ).toBeUndefined()
  })

  it("selects Jev for a decision key only on OpenRouter settings", () => {
    expect(
      knowledgePlaneSettingsProblem({
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_URL: "https://api.openai.com/v1",
        MODEL_PROVIDER_API_KEY: "key",
        DECISION_MODEL_API_KEY: "decision-key",
      }),
    ).toBe("no-decision-model")
  })

  it("fails synth with no modelProvider, and names it", () => {
    const app = new cdk.App()
    const stack = new cdk.Stack(app, "Stack", {
      env: { account: "123456789012", region: "us-east-1" },
    })
    expect(
      () =>
        new CtxPipe(stack, "CtxPipe", {
          customDomain: testDomain(stack),
        } as unknown as CtxPipeProps),
    ).toThrow(/modelProvider/)
  })

  it.each<[string, Pick<CtxPipeProps, "modelProvider" | "decisionModel">]>([
    [
      "openai-like on another API",
      {
        modelProvider: openAiLike({ models: { fast: "gpt-6-luna" } }),
        decisionModel: TEST_DECISION_MODEL,
      },
    ],
    [
      "bedrock with no models",
      {
        modelProvider: { kind: "bedrock" },
        decisionModel: TEST_DECISION_MODEL,
      },
    ],
  ])(
    "gives %s no setting that names OpenRouter",
    { timeout: 30_000 },
    (_, props) => {
      const app = new cdk.App()
      const stack = new cdk.Stack(app, "Stack", {
        env: { account: "123456789012", region: "us-east-1" },
      })
      new CtxPipe(stack, "CtxPipe", {
        customDomain: testDomain(stack),
        ...props,
      })
      const environment = backendEnvironment(Template.fromStack(stack))
      expect(JSON.stringify(environment)).not.toMatch(/openrouter/i)
      expect(environment.DECISION_MODEL_PROVIDER).toBe(
        TEST_DECISION_MODEL.provider,
      )
    },
  )
})
