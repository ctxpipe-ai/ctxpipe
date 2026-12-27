// The decision model of the knowledge plane (ADR-068): the model that
// answers the typed questions of the layer judge and of the disagreement
// check. The calls go through the `decide()` activity of TanStack AI with the
// adapter of the configured provider. With no decision settings, the model is
// Jev with the `MODEL_PROVIDER_*` values only when those choose OpenRouter
// (the hosted setup); each other install has no decision model (CTX-2079).
import type { AnyEvaluateAdapter } from "@tanstack/ai"
import { createGeminiDecider } from "@tanstack/ai-gemini"
import { createOpenaiDecider } from "@tanstack/ai-openai"
import { createOpenRouterDecider } from "@tanstack/ai-openrouter"
import { z } from "zod"

import {
  choosesOpenRouter,
  JEV_PROVIDER,
} from "../../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import {
  decisionModelShape,
  dropEmptyEnvValues,
} from "../services/modelTierSpecs.js"
import { openRouterProvider } from "../services/openRouterProvider.js"
import { planeModelRoute } from "../services/planeModels.js"

/** The Jev model of the OpenRouter Decisions API: the default model of the `openrouter` decision provider. */
export const JEV_MODEL = `${JEV_PROVIDER}/jev-1.14`

export type DecisionModel = {
  provider: NonNullable<
    z.infer<typeof decisionModelShape.DECISION_MODEL_PROVIDER>
  >
  model: string
  apiKey: string
  baseUrl?: string
}

const decisionEnvSchema = z.preprocess(
  dropEmptyEnvValues,
  z.object(decisionModelShape),
)

/**
 * The decision model of the backend settings, or null when the settings
 * cannot reach one. `DECISION_MODEL_PROVIDER` (default `openrouter` only
 * when the model settings go to OpenRouter) and
 * `DECISION_MODEL_NAME` (default: the model of the provider) select the
 * model. `DECISION_MODEL_URL` and `DECISION_MODEL_API_KEY` give the
 * endpoint. For OpenRouter with no `DECISION_MODEL_API_KEY`, model settings
 * that go to OpenRouter give the URL and the key (`planeModelRoute`). Each
 * other install (OpenAI-compatible, Bedrock, Azure) must set a decision key
 * of its own: no decision model is on Bedrock or Azure.
 */
export function decisionModelSettings(): DecisionModel | null {
  const env = decisionEnvSchema.safeParse(process.env)
  if (!env.success) return null
  const provider =
    env.data.DECISION_MODEL_PROVIDER ??
    (choosesOpenRouter(process.env) ? "openrouter" : undefined)
  if (!provider) return null
  const model =
    env.data.DECISION_MODEL_NAME ?? DECISION_PROVIDERS[provider].defaultModel
  const apiKey = env.data.DECISION_MODEL_API_KEY
  const baseUrl = env.data.DECISION_MODEL_URL
  if (apiKey) return { provider, model, apiKey, baseUrl }
  if (provider !== "openrouter") return null
  // Jev with the key of the model settings: only when they go to OpenRouter.
  const route = planeModelRoute()
  if (route?.kind !== "openrouter") return null
  return {
    provider,
    model,
    apiKey: route.apiKey,
    baseUrl: baseUrl ?? route.baseUrl,
  }
}

type DecisionCall = {
  adapter: AnyEvaluateAdapter
  modelOptions?: { provider: ReturnType<typeof openRouterProvider> }
}

/**
 * Each decision provider: its default model, and its `decide()` adapter and
 * model options. A call to OpenRouter carries the provider block of ADR-070,
 * so it goes only to ZDR endpoints (ADR-068 decision 7). Another provider
 * gets no OpenRouter field: the data terms of the operator's provider apply.
 */
const DECISION_PROVIDERS: Record<
  DecisionModel["provider"],
  {
    defaultModel: string
    call: (settings: DecisionModel) => DecisionCall
  }
> = {
  openrouter: {
    defaultModel: JEV_MODEL,
    call: ({ model, apiKey, baseUrl }) => ({
      adapter: createOpenRouterDecider(model, apiKey, { baseURL: baseUrl }),
      modelOptions: { provider: openRouterProvider() },
    }),
  },
  openai: {
    defaultModel: "gpt-6-luna",
    // No retry in the SDK: the hedge of `decideNoul` is the only second
    // request, and the time limit is that of the caller.
    call: ({ model, apiKey, baseUrl }) => ({
      adapter: createOpenaiDecider(model, apiKey, {
        baseURL: baseUrl,
        maxRetries: 0,
      }),
    }),
  },
  gemini: {
    defaultModel: "gemini-decision-1",
    call: ({ model, apiKey, baseUrl }) => ({
      adapter: createGeminiDecider(model, apiKey, { baseURL: baseUrl }),
    }),
  },
}

/** The `decide()` adapter and model options of `settings`. */
export function decisionAdapter(settings: DecisionModel): DecisionCall {
  return DECISION_PROVIDERS[settings.provider].call(settings)
}
