import { z } from "zod"

import {
  missingModelSettings,
  modelProviderUrl,
} from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import {
  type ReasoningEffort,
  restrictModelParamsForProvider,
  withCallEffort,
} from "./modelParams.js"
import {
  dropEmptyEnvValues,
  modelNameShape,
  tierModelNames,
  tierModelSpec,
} from "./modelTierSpecs.js"
import { modelParamsFromSpec, modelSpecBase } from "./parseModelSpec.js"
import { azureModelProvider } from "./providers/azureModelProvider.js"
import { bedrockModelProvider } from "./providers/bedrockModelProvider.js"
import { openAILikeModelProvider } from "./providers/openAILikeModelProvider.js"
import { openrouterModelProvider } from "./providers/openrouterModelProvider.js"
import type { ModelTier, ProviderCallOpts } from "./providers/providerTypes.js"

/**
 * The base URL and key of OpenAI-compatible model settings (`openrouter` or
 * `openai-like`), or null when the settings have none. A deployment with
 * `MODEL_PROVIDER` `bedrock` or `azure`, or with no `MODEL_PROVIDER`, gets
 * null: its content must not go to a provider that the operator did not
 * choose.
 */
export function openAiCompatibleSettings(): {
  base: string
  apiKey: string
} | null {
  const settings = z
    .preprocess(
      dropEmptyEnvValues,
      z.object({
        MODEL_PROVIDER: z.enum(["openrouter", "openai-like"]),
        MODEL_PROVIDER_API_KEY: z.string(),
        MODEL_PROVIDER_URL: z.string().url().optional(),
      }),
    )
    .safeParse(process.env)
  if (!settings.success) return null
  const base = modelProviderUrl(
    settings.data.MODEL_PROVIDER,
    settings.data.MODEL_PROVIDER_URL,
  )
  return base ? { base, apiKey: settings.data.MODEL_PROVIDER_API_KEY } : null
}

const modelProviderSchema = z.enum([
  "openai-like",
  "openrouter",
  "azure",
  "bedrock",
])

const modelEnvSchema = z.preprocess(
  dropEmptyEnvValues,
  z
    .object({
      MODEL_PROVIDER: modelProviderSchema.optional(),
      MODEL_PROVIDER_API_KEY: z.string().optional(),
      MODEL_PROVIDER_URL: z.string().url().optional(),
      MODEL_BEDROCK_AWS_REGION: z.string().optional(),
      ...modelNameShape,
    })
    // One rule for the settings that a provider must set
    // (`missingModelSettings`): the env contract and the start log apply it
    // too. The result carries the tier models with the provider defaults.
    .transform((data, ctx) => {
      const missing = missingModelSettings(data)
      for (const name of missing)
        ctx.addIssue({
          code: "custom",
          message: `${name} is required: MODEL_PROVIDER ${data.MODEL_PROVIDER ?? "(unset)"} has no default for it`,
          path: [name],
        })
      const keyMissing =
        data.MODEL_PROVIDER !== "bedrock" &&
        !data.MODEL_PROVIDER_API_KEY?.trim()
      if (keyMissing)
        ctx.addIssue({
          code: "custom",
          message: "MODEL_PROVIDER_API_KEY is required for LLM operations",
          path: ["MODEL_PROVIDER_API_KEY"],
        })
      const names = tierModelNames(data)
      if (missing.length > 0 || keyMissing || !data.MODEL_PROVIDER || !names)
        return z.NEVER
      return { ...data, MODEL_PROVIDER: data.MODEL_PROVIDER, ...names }
    }),
)

/** True when the deployment sets enough model settings for `getModel`. */
export function modelProviderConfigured(): boolean {
  return modelEnvSchema.safeParse(process.env).success
}

type GetModelOptions = {
  /** Fixed-purpose model selection; bypasses the configurable tier fallback chain. */
  model?: string
  temperature?: number
  /**
   * The reasoning effort of this call, over the effort of the tier model
   * spec. A call that answers one word or one boolean needs little reasoning
   * (CTX-2112). It only lowers an effort that the spec sets
   * (`withCallEffort`).
   */
  effort?: ReasoningEffort
  /** The generation span name of host calls. */
  name?: string
  /** Name of the forced structured output tool. */
  outputName?: string
}

function uniqueModelChain(ids: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const base = modelSpecBase(id)
    if (!base) continue
    if (seen.has(base)) continue
    seen.add(base)
    out.push(base)
  }
  return out
}

/** Resolve the shared deployment settings for host and legacy calls. */
export function modelCallSettings(tier: ModelTier, options?: GetModelOptions) {
  const env = modelEnvSchema.parse(process.env)
  const fast = env.MODEL_FAST_NAME
  const medium = env.MODEL_MEDIUM_NAME
  const high = env.MODEL_HIGH_NAME
  const primarySpec = options?.model ?? tierModelSpec(tier, env)
  const rawModels = options?.model
    ? [options.model]
    : tier === "fast"
      ? [fast, medium, high]
      : tier === "medium"
        ? [medium, fast, high]
        : [high, medium, fast]
  const models = uniqueModelChain(rawModels)

  const modelParams = restrictModelParamsForProvider(
    withCallEffort(modelParamsFromSpec(primarySpec), options?.effort),
    env.MODEL_PROVIDER,
  )

  const callOpts: ProviderCallOpts = {
    models,
    modelParams,
    apiKey: env.MODEL_PROVIDER_API_KEY?.trim() ?? "",
    temperature: options?.temperature,
    name: options?.name,
    outputName: options?.outputName,
    env: {
      MODEL_PROVIDER_URL: env.MODEL_PROVIDER_URL,
      MODEL_BEDROCK_AWS_REGION: env.MODEL_BEDROCK_AWS_REGION,
      AWS_REGION: process.env.AWS_REGION,
      AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
    },
  }

  return { provider: env.MODEL_PROVIDER, callOpts }
}

/** Return a TanStack adapter for one host model call. */
export function getModel(tier: ModelTier, options?: GetModelOptions) {
  const { provider, callOpts } = modelCallSettings(tier, options)
  let providerFn = openAILikeModelProvider
  if (provider === "bedrock") providerFn = bedrockModelProvider
  if (provider === "azure") providerFn = azureModelProvider
  if (provider === "openrouter") providerFn = openrouterModelProvider
  return providerFn(callOpts)
}
