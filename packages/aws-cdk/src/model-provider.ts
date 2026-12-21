import * as cdk from "aws-cdk-lib"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import type { Construct } from "constructs"

import {
  BEDROCK_DEFAULT_FAST_MODEL,
  bedrockPlaneEmbeddingModel,
  bedrockProfileGeography,
  isOpenRouterUrl,
  JEV_PROVIDER,
  knowledgePlaneSettingsProblem,
  OPENROUTER_PROVIDER_SLUG,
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
  /** Value for MODEL_PROVIDER_ALLOWLIST (OpenRouter provider slugs). */
  readonly providerAllowlist?: string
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
 * The default Bedrock embedding model of the model proxy in a concrete
 * `region`. It is a model that a new AWS account can call. Where Bedrock has
 * a geographic profile of it, it is the model of the knowledge plane, so
 * that both paths call one model.
 */
function defaultBedrockEmbeddingModel(region: string): string {
  return bedrockProfileGeography(region)
    ? bedrockPlaneEmbeddingModel(region)
    : DEFAULT_BEDROCK_EMBEDDING_MODEL
}

/**
 * Adds to `scope` the conditions that apply the rule of
 * `defaultBedrockEmbeddingModel` to `region` at deploy time, and returns the
 * model id. Use it for a stack with no concrete Region. The rule reads only
 * the prefix of the Region, so it also works in a Region that is newer than
 * this release.
 */
function addDeployTimeEmbeddingModel(scope: Construct, region: string): string {
  const parts = cdk.Fn.split("-", region)
  const prefixIs = (prefix: string) =>
    cdk.Fn.conditionEquals(cdk.Fn.select(0, parts), prefix)
  const inUs = new cdk.CfnCondition(scope, "BedrockEmbeddingInUs", {
    // A GovCloud Region (us-gov-…) has no profile.
    expression: cdk.Fn.conditionAnd(
      prefixIs("us"),
      cdk.Fn.conditionNot(
        cdk.Fn.conditionEquals(cdk.Fn.select(1, parts), "gov"),
      ),
    ),
  })
  const inEu = new cdk.CfnCondition(scope, "BedrockEmbeddingInEu", {
    expression: prefixIs("eu"),
  })
  return cdk.Fn.conditionIf(
    inUs.logicalId,
    "us.cohere.embed-v4:0",
    cdk.Fn.conditionIf(
      inEu.logicalId,
      "eu.cohere.embed-v4:0",
      DEFAULT_BEDROCK_EMBEDDING_MODEL,
    ),
  ).toString()
}

export function validateModelProvider(props: CtxPipeModelProviderProps): void {
  // An app in JavaScript can omit it: no provider is the default.
  if (!props)
    throw new Error(
      "CtxPipe requires modelProvider: an openai-like provider (baseUrl, apiKey, models.fast) or bedrock",
    )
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

  // An app in JavaScript can omit `models`: no tier model is the default.
  const fast = props.models?.fast?.trim()
  if (!fast) {
    throw new Error(
      "OpenAI-like modelProvider requires models.fast (non-empty model ID)",
    )
  }

  // The backend does not start with such an allowlist. An empty list is a
  // mistake: it must not remove the filter with no error.
  const allowlist = props.providerAllowlist
  if (allowlist === undefined) return
  if (allowlist.length === 0) {
    throw new Error(
      "modelProvider.providerAllowlist must hold at least one OpenRouter provider; omit it to allow each provider",
    )
  }
  const badSlug = allowlist.find((slug) => !OPENROUTER_PROVIDER_SLUG.test(slug))
  if (badSlug !== undefined) {
    throw new Error(
      `modelProvider.providerAllowlist must hold OpenRouter provider slugs, for example "google-vertex"; got ${JSON.stringify(badSlug)}`,
    )
  }
  if (!isOpenRouterUrl(props.baseUrl)) {
    throw new Error(
      `modelProvider.providerAllowlist filters OpenRouter providers, so it needs a baseUrl on openrouter.ai; got ${JSON.stringify(props.baseUrl)}`,
    )
  }
}

/**
 * The model settings of `props` in `target`: the construct that holds the
 * settings, or the Region of the stack.
 */
export function resolveModelProvider(
  props: CtxPipeModelProviderProps,
  target: Construct | string,
): ResolvedModelProviderConfig {
  validateModelProvider(props)

  if (isBedrockProvider(props)) {
    const region =
      props.region?.trim() ||
      (typeof target === "string" ? target : cdk.Stack.of(target).region)
    const tiers = resolveTierModels({
      ...props.models,
      // A model that a new AWS account can call. The construct sets no
      // vision model: the backend picks it (`bedrockVisionModel`).
      fast: props.models?.fast?.trim() || BEDROCK_DEFAULT_FAST_MODEL,
    })

    return {
      kind: "bedrock",
      provider: "bedrock",
      region,
      fastModel: tiers.fast,
      mediumModel: tiers.medium,
      highModel: tiers.high,
      embeddingModel:
        props.models?.embedding?.trim() ||
        (cdk.Token.isUnresolved(region) && typeof target !== "string"
          ? addDeployTimeEmbeddingModel(target, region)
          : defaultBedrockEmbeddingModel(region)),
      visionModel: props.models?.vision?.trim() || undefined,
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
    providerAllowlist: props.providerAllowlist?.join(","),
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

  if (resolved.providerAllowlist) {
    environment.MODEL_PROVIDER_ALLOWLIST = resolved.providerAllowlist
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

/**
 * Throws when the model settings in `config` cannot serve the knowledge
 * plane. Such a stack deploys with no error, but no Workspace becomes ready.
 */
export function checkKnowledgePlaneSettings(
  config: ModelContainerConfig,
): void {
  // A value that the containers get at deploy (a secret or a token): set,
  // and not on OpenRouter. A base URL that the app makes, for example of a
  // model gateway, is not `openrouter.ai`.
  const DEPLOY_TIME_VALUE = "https://deploy-time.invalid/"
  // The props to change for each problem.
  const fixes: Record<
    NonNullable<ReturnType<typeof knowledgePlaneSettingsProblem>>,
    string
  > = {
    "no-provider": "set modelProvider",
    "unsupported-provider": "use an openai-like or a bedrock modelProvider",
    "bad-url": "set modelProvider.baseUrl to a URL",
    "no-api-key": "set modelProvider.apiKey",
    "no-region": "set modelProvider.region",
    "no-decision-model": `set decisionModel. Only a modelProvider with a baseUrl on openrouter.ai can omit it (then the decision model is Jev on OpenRouter); Bedrock and another base URL have no decision model`,
    "allowlist-without-jev": `add "${JEV_PROVIDER}" (the OpenRouter provider of Jev) to modelProvider.providerAllowlist, or set a decisionModel that is not Jev (another provider or model)`,
  }
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(config.environment))
    env[name] = cdk.Token.isUnresolved(value) ? DEPLOY_TIME_VALUE : value
  for (const name of Object.keys(config.secrets)) env[name] = DEPLOY_TIME_VALUE
  const problem = knowledgePlaneSettingsProblem(env)
  if (problem)
    throw new Error(
      `The model settings cannot serve the knowledge plane (${problem}): ${fixes[problem]}.`,
    )
}
