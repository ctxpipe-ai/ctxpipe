import { z } from "zod"

import {
  type ModelParams,
  mergeModelParams,
  type ReasoningEffort,
  restrictModelParamsForProvider,
} from "./modelParams.js"
import {
  dropEmptyEnvValues,
  modelNameShape,
  tierModelSpec,
} from "./modelTierSpecs.js"
import { DEFAULT_OPENROUTER_BASE } from "./openRouterProvider.js"
import { modelParamsFromSpec, modelSpecBase } from "./parseModelSpec.js"
import { azureModelProvider } from "./providers/azureModelProvider.js"
import { bedrockModelProvider } from "./providers/bedrockModelProvider.js"
import { openAILikeModelProvider } from "./providers/openAILikeModelProvider.js"
import { openrouterModelProvider } from "./providers/openrouterModelProvider.js"
import type { ModelTier, ProviderCallOpts } from "./providers/providerTypes.js"

/**
 * The OpenRouter base URL and key of the backend model settings, or null
 * when the settings do not point at OpenRouter. A model that is only on
 * OpenRouter (Jev, the vision model) gets null for a deployment with
 * `MODEL_PROVIDER` `bedrock` or `azure`: its content must not go to a
 * provider that the operator did not choose.
 */
export function openRouterSettings(): { base: string; apiKey: string } | null {
  const settings = z
    .preprocess(
      dropEmptyEnvValues,
      z.object({
        MODEL_PROVIDER: z.string().default("openai-like"),
        MODEL_PROVIDER_API_KEY: z.string().optional(),
        MODEL_PROVIDER_URL: z.string().url().default(DEFAULT_OPENROUTER_BASE),
      }),
    )
    .safeParse(process.env)
  if (
    !settings.success ||
    !["openrouter", "openai-like"].includes(settings.data.MODEL_PROVIDER) ||
    !settings.data.MODEL_PROVIDER_API_KEY
  )
    return null
  return {
    base: settings.data.MODEL_PROVIDER_URL,
    apiKey: settings.data.MODEL_PROVIDER_API_KEY,
  }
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
      MODEL_PROVIDER: modelProviderSchema.default("openai-like"),
      MODEL_PROVIDER_API_KEY: z.string().optional(),
      MODEL_PROVIDER_URL: z.string().url().optional(),
      MODEL_BEDROCK_AWS_REGION: z.string().optional(),
      ...modelNameShape,
    })
    .superRefine((data, ctx) => {
      if (data.MODEL_PROVIDER === "azure") {
        if (!data.MODEL_PROVIDER_URL?.trim()) {
          ctx.addIssue({
            code: "custom",
            message: `MODEL_PROVIDER_URL is required when MODEL_PROVIDER is ${data.MODEL_PROVIDER}`,
            path: ["MODEL_PROVIDER_URL"],
          })
        }
      }

      if (
        data.MODEL_PROVIDER !== "bedrock" &&
        !data.MODEL_PROVIDER_API_KEY?.trim()
      ) {
        ctx.addIssue({
          code: "custom",
          message: "MODEL_PROVIDER_API_KEY is required for LLM operations",
          path: ["MODEL_PROVIDER_API_KEY"],
        })
      }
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
   * (CTX-2112). It applies only when the spec sets an effort: a model with
   * no reasoning can refuse the field.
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

function buildModelParamsForSpec(
  spec: string,
  effort?: ReasoningEffort,
): ModelParams | undefined {
  let params = modelParamsFromSpec(spec)
  if (effort && params.reasoning?.effort)
    params = mergeModelParams(params, { reasoning: { effort } })
  return Object.keys(params).length > 0 ? params : undefined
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
    buildModelParamsForSpec(primarySpec, options?.effort),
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
