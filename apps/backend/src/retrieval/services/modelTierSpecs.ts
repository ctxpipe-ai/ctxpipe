import { z } from "zod"

import {
  BEDROCK_DEFAULT_FAST_MODEL,
  tierDefaultsProvider,
} from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import type { ModelTier } from "./providers/providerTypes.js"

/** An empty value is unset, as in `parseEnv`: Compose passes unset settings as "". */
export function dropEmptyEnvValues(env: unknown) {
  return Object.fromEntries(
    Object.entries(env as Record<string, string | undefined>).filter(
      ([, value]) => value?.trim() !== "",
    ),
  )
}

/**
 * The tier models when the model settings choose OpenRouter and set none
 * (hosted). No other provider gets them (CTX-2079). The one source for
 * every caller.
 */
const openRouterTierModels = {
  MODEL_FAST_NAME: "openai/gpt-6-luna?reasoning.effort=high",
  MODEL_MEDIUM_NAME: "openai/gpt-6-luna?reasoning.effort=xhigh",
  MODEL_HIGH_NAME: "openai/gpt-6-luna?reasoning.effort=xhigh",
}

/** The model name settings. `tierModelNames` gives the tier defaults. */
export const modelNameShape = {
  MODEL_FAST_NAME: z.string().optional(),
  MODEL_MEDIUM_NAME: z.string().optional(),
  MODEL_HIGH_NAME: z.string().optional(),
  MODEL_EMBEDDING_NAME: z.string().optional(),
  /**
   * The one model that reads the images of the knowledge plane (ADR-068
   * decision 6), on the install's model provider. It must take image input
   * and a JSON schema; on OpenRouter it must have a ZDR endpoint. With no
   * value, the model provider gives the default (`defaultVisionModel`).
   */
  MODEL_VISION_NAME: z
    .string()
    .trim()
    .min(1, "MODEL_VISION_NAME must name one vision model")
    .optional(),
}

/**
 * The decision model settings of the knowledge plane
 * (`decisionModelSettings`): the one source for the start check of the
 * backend and for the decision client. All are optional here. With none
 * set, the decision model is Jev with the `MODEL_PROVIDER_*` values when
 * those choose OpenRouter; each other install has no decision model.
 */
export const decisionModelShape = {
  DECISION_MODEL_PROVIDER: z
    .enum(["openrouter", "openai", "gemini"])
    .optional(),
  DECISION_MODEL_NAME: z.string().trim().min(1).optional(),
  DECISION_MODEL_URL: z.string().url().optional(),
  DECISION_MODEL_API_KEY: z.string().min(1).optional(),
}

/**
 * The default vision model of the knowledge plane for each HTTP model
 * provider of the plane (`planeModelRoute`), when `MODEL_VISION_NAME` is not
 * set: GPT-6.1 Terra, the choice of the vision eval, with the model id of the
 * provider. Bedrock has its own rule (`bedrockVisionModel`).
 */
export const defaultVisionModels = {
  openrouter: "openai/gpt-6.1-terra",
  openai: "gpt-6.1-terra",
} as const

type TierModelNames = Record<
  "MODEL_FAST_NAME" | "MODEL_MEDIUM_NAME" | "MODEL_HIGH_NAME",
  string
>

/**
 * The tier model specs of `env`, with the defaults of the chosen provider:
 * the OpenRouter tier models when the settings choose OpenRouter, and a fast
 * model on Bedrock. Another provider has no default fast model: then it
 * gives undefined (`missingModelSettings` names `MODEL_FAST_NAME`). An unset
 * medium tier is the fast one, and an unset high tier the medium one.
 */
export function tierModelNames(
  env: Readonly<Record<string, string | undefined>>,
): TierModelNames | undefined {
  const provider = tierDefaultsProvider(env)
  const defaults: Partial<TierModelNames> =
    provider === "openrouter"
      ? openRouterTierModels
      : provider === "bedrock"
        ? { MODEL_FAST_NAME: BEDROCK_DEFAULT_FAST_MODEL }
        : {}
  const fast = env.MODEL_FAST_NAME?.trim() || defaults.MODEL_FAST_NAME
  if (!fast) return undefined
  const medium =
    env.MODEL_MEDIUM_NAME?.trim() || defaults.MODEL_MEDIUM_NAME || fast
  const high = env.MODEL_HIGH_NAME?.trim() || defaults.MODEL_HIGH_NAME || medium
  return {
    MODEL_FAST_NAME: fast,
    MODEL_MEDIUM_NAME: medium,
    MODEL_HIGH_NAME: high,
  }
}

export function tierModelSpec(tier: ModelTier, names: TierModelNames): string {
  if (tier === "fast") return names.MODEL_FAST_NAME
  if (tier === "medium") return names.MODEL_MEDIUM_NAME
  return names.MODEL_HIGH_NAME
}
