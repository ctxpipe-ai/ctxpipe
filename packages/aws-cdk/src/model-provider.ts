import * as cdk from "aws-cdk-lib"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"

import {
  bedrockGeography,
  bedrockPlaneEmbeddingModel,
} from "./internal/knowledge-plane-settings"
import type {
  CtxPipeDecisionModelProps,
  CtxPipeModelProviderProps,
} from "./types"

const DEFAULT_BEDROCK_EMBEDDING_MODEL = "cohere.embed-v4:0"
const BEDROCK_EMBEDDING_MODEL_PREFIX = "cohere.embed"
const BEDROCK_INFERENCE_PROFILE_PREFIX =
  /^(?:global|us|eu|ap|apac|au|jp|us-gov)\./i

type ModelProviderKind = "openai-like" | "bedrock"

interface ModelProviderSecretBinding {
  readonly secret: secretsmanager.ISecret
  readonly field: string
}

export interface ResolvedModelProviderConfig {
  readonly kind: ModelProviderKind
  /** Value for MODEL_PROVIDER */
  readonly provider: ModelProviderKind
  /** OpenAI-compatible base URL; omitted for native Bedrock SDK auth. */
  readonly baseUrl?: string
  readonly region?: string
  readonly fastModel: string
  readonly mediumModel: string
  readonly highModel: string
  readonly embeddingModel?: string
  readonly visionModel?: string
  readonly consumerApiKey?: cdk.SecretValue
  readonly consumerApiKeyBinding?: ModelProviderSecretBinding
  readonly taskRolePolicy?: iam.PolicyStatement
}

/** The decision model settings, without the key (a secret). */
export interface ResolvedDecisionModelConfig {
  readonly provider: CtxPipeDecisionModelProps["provider"]
  readonly model?: string
  readonly baseUrl?: string
}

interface ModelContainerConfig {
  readonly environment: Record<string, string>
  readonly secrets: Record<string, ecs.Secret>
}

function isBedrockProvider(
  props: CtxPipeModelProviderProps,
): props is Extract<CtxPipeModelProviderProps, { kind: "bedrock" }> {
  return props.kind === "bedrock"
}

function resolveTierModels(models: {
  fast: string
  medium?: string
  high?: string
}): { fast: string; medium: string; high: string } {
  const fast = models.fast.trim()
  const medium = models.medium?.trim() || fast
  const high = models.high?.trim() || medium
  return { fast, medium, high }
}

function bedrockTaskRolePolicy(): iam.PolicyStatement {
  return new iam.PolicyStatement({
    actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
    resources: ["*"],
  })
}

function normalizeBedrockEmbeddingModelId(modelId: string): string {
  return modelId.replace(BEDROCK_INFERENCE_PROFILE_PREFIX, "")
}

/**
 * The default Bedrock models in `region`: models that a new AWS account can
 * call. An unresolved Region (a stack with no concrete Region) has no
 * geography, so it gets the embedding model id with no profile and no
 * vision model; the backend picks the vision model at start.
 */
function defaultBedrockModels(region: string): {
  fast: string
  embedding: string
  vision?: string
} {
  const fast = "openai.gpt-oss-120b-1:0"
  if (cdk.Token.isUnresolved(region))
    return { fast, embedding: DEFAULT_BEDROCK_EMBEDDING_MODEL }
  const planeEmbedding = bedrockPlaneEmbeddingModel(region)
  const geography = bedrockGeography(region)
  return {
    fast,
    // The plane model when it is Cohere, so that both paths call one model.
    embedding: planeEmbedding.includes(BEDROCK_EMBEDDING_MODEL_PREFIX)
      ? planeEmbedding
      : DEFAULT_BEDROCK_EMBEDDING_MODEL,
    // A new account can call Nova 2 Lite, not GPT-6.1 Terra (CTX-1746). Its
    // US and EU profiles are known; another geography keeps GPT-6.1 Terra.
    vision:
      geography === "us" || geography === "eu"
        ? `${geography}.amazon.nova-2-lite-v1:0`
        : `${geography ? `${geography}.` : ""}openai.gpt-6.1-terra`,
  }
}

export function validateModelProvider(props: CtxPipeModelProviderProps): void {
  if (isBedrockProvider(props)) {
    const embedding = props.models?.embedding?.trim()
    if (
      embedding &&
      !normalizeBedrockEmbeddingModelId(embedding)
        .toLowerCase()
        .startsWith(BEDROCK_EMBEDDING_MODEL_PREFIX)
    ) {
      throw new Error(
        `Bedrock modelProvider requires models.embedding to be a Cohere embedding model ID (prefix "${BEDROCK_EMBEDDING_MODEL_PREFIX}")`,
      )
    }
    return
  }

  if (!props.baseUrl?.trim()) {
    throw new Error("OpenAI-like modelProvider requires baseUrl")
  }

  const fast = props.models.fast?.trim()
  if (!fast) {
    throw new Error(
      "OpenAI-like modelProvider requires models.fast (non-empty model ID)",
    )
  }
}

export function resolveModelProvider(
  props: CtxPipeModelProviderProps,
  stackRegion: string,
): ResolvedModelProviderConfig {
  validateModelProvider(props)

  if (isBedrockProvider(props)) {
    const region = props.region?.trim() || stackRegion
    const defaults = defaultBedrockModels(region)
    const tiers = resolveTierModels({
      ...props.models,
      fast: props.models?.fast?.trim() || defaults.fast,
    })

    return {
      kind: "bedrock",
      provider: "bedrock",
      region,
      fastModel: tiers.fast,
      mediumModel: tiers.medium,
      highModel: tiers.high,
      embeddingModel: props.models?.embedding?.trim() || defaults.embedding,
      visionModel: props.models?.vision?.trim() || defaults.vision,
      taskRolePolicy: bedrockTaskRolePolicy(),
    }
  }

  const tiers = resolveTierModels(props.models)
  const embeddingModel = props.models.embedding?.trim() || undefined

  return {
    kind: "openai-like",
    provider: "openai-like",
    baseUrl: props.baseUrl.trim(),
    fastModel: tiers.fast,
    mediumModel: tiers.medium,
    highModel: tiers.high,
    embeddingModel,
    visionModel: props.models.vision?.trim() || undefined,
    consumerApiKey: props.apiKey,
  }
}

/** The decision model settings of `props`, checked. */
export function resolveDecisionModel(
  props: CtxPipeDecisionModelProps,
): ResolvedDecisionModelConfig {
  const model = props.model?.trim()
  const baseUrl = props.baseUrl?.trim()
  if (props.model !== undefined && !model)
    throw new Error("decisionModel.model must not be blank")
  if (props.baseUrl !== undefined && !baseUrl)
    throw new Error("decisionModel.baseUrl must not be blank")
  return { provider: props.provider, model, baseUrl }
}

export function buildModelContainerConfig(
  resolved: ResolvedModelProviderConfig,
  decision?: ResolvedDecisionModelConfig & {
    readonly apiKeyBinding: ModelProviderSecretBinding
  },
): ModelContainerConfig {
  const environment: Record<string, string> = {
    MODEL_PROVIDER: resolved.provider,
    MODEL_FAST_NAME: resolved.fastModel,
    MODEL_MEDIUM_NAME: resolved.mediumModel,
    MODEL_HIGH_NAME: resolved.highModel,
  }

  if (resolved.baseUrl) {
    environment.MODEL_PROVIDER_URL = resolved.baseUrl
  }

  if (resolved.region) {
    environment.MODEL_BEDROCK_AWS_REGION = resolved.region
  }

  if (resolved.visionModel) {
    environment.MODEL_VISION_NAME = resolved.visionModel
  }

  if (resolved.embeddingModel) {
    environment.MODEL_EMBEDDING_NAME = resolved.embeddingModel
  }

  const secrets: Record<string, ecs.Secret> = {}

  if (resolved.kind === "openai-like" && resolved.consumerApiKeyBinding) {
    secrets.MODEL_PROVIDER_API_KEY = ecs.Secret.fromSecretsManager(
      resolved.consumerApiKeyBinding.secret,
      resolved.consumerApiKeyBinding.field,
    )
  }

  if (decision) {
    environment.DECISION_MODEL_PROVIDER = decision.provider
    if (decision.model) environment.DECISION_MODEL_NAME = decision.model
    if (decision.baseUrl) environment.DECISION_MODEL_URL = decision.baseUrl
    secrets.DECISION_MODEL_API_KEY = ecs.Secret.fromSecretsManager(
      decision.apiKeyBinding.secret,
      decision.apiKeyBinding.field,
    )
  }

  return { environment, secrets }
}
