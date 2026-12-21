/**
 * The rule for model settings that can serve the knowledge plane. The plane
 * calls three models: the embedding model and the vision model, on the
 * install's model provider (OpenRouter, an OpenAI-compatible API, or
 * Bedrock; Azure has none), and the decision model. The `DECISION_MODEL_*`
 * settings select the decision model. When the model settings choose
 * OpenRouter, the decision model can be Jev with these settings (ADR-068,
 * amendment of CTX-1721). With settings that fail this rule, no Workspace
 * becomes ready on the plane.
 *
 * This is the one copy of the rule. The worker applies it at start and
 * before each projection (`apps/backend/src/knowledge-plane/model-settings.ts`);
 * the backend images copy this file for that. The env contract test
 * (`apps/backend/src/config/deploy-env-contract.ts`) applies it to the
 * construct and to Compose, and the construct applies it at synth
 * (`checkKnowledgePlaneSettings`).
 * Keep the file free of imports. The values are environment values, as a
 * backend process gets them; an empty value is unset, as in `parseEnv`.
 */

/** The `MODEL_PROVIDER_URL` default of `MODEL_PROVIDER` `openrouter`. */
export const OPENROUTER_DEFAULT_URL = "https://openrouter.ai/api/v1"

/** The OpenRouter provider that serves the Jev model. */
export const JEV_PROVIDER = "typesafe"

/**
 * An OpenRouter provider slug of `MODEL_PROVIDER_ALLOWLIST`: a base provider
 * slug of the OpenRouter provider list (`GET /api/v1/providers`), for
 * example `google-vertex`.
 */
export const OPENROUTER_PROVIDER_SLUG = /^[a-z0-9][a-z0-9-]*$/

/** True for a URL on the host of the OpenRouter API. */
export function isOpenRouterUrl(url: string): boolean {
  try {
    return new URL(url).hostname === "openrouter.ai"
  } catch {
    return false
  }
}

/**
 * True when the model settings choose OpenRouter: `MODEL_PROVIDER`
 * `openrouter` (with any URL, for a gateway in front of OpenRouter), or
 * `openai-like` with a `MODEL_PROVIDER_URL` on OpenRouter. Only then do the
 * OpenRouter defaults apply (the tier models and Jev). The operator must
 * choose OpenRouter: no other setting points at it by default (CTX-2079).
 * It differs from `isOpenRouterCall` of the backend on purpose: with no
 * `MODEL_PROVIDER` and a URL on OpenRouter, a call still gets the ZDR block,
 * but the settings get no OpenRouter default.
 */
export function choosesOpenRouter(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const kind = env.MODEL_PROVIDER?.trim()
  if (kind === "openrouter") return true
  const url = env.MODEL_PROVIDER_URL?.trim()
  return kind === "openai-like" && !!url && isOpenRouterUrl(url)
}

/**
 * The base URL of an OpenAI-compatible model provider: `MODEL_PROVIDER_URL`,
 * else the OpenRouter URL for `MODEL_PROVIDER` `openrouter`. Another
 * provider has no default URL, and settings with no `MODEL_PROVIDER` have
 * no URL: then it gives undefined (CTX-2079).
 */
export function modelProviderUrl(
  kind: string | undefined,
  url: string | undefined,
): string | undefined {
  const provider = kind?.trim()
  if (!provider) return undefined
  return (
    url?.trim() ||
    (provider === "openrouter" ? OPENROUTER_DEFAULT_URL : undefined)
  )
}

/**
 * The provider whose default tier models apply to `env`: `openrouter` when
 * the settings choose OpenRouter, `bedrock` on Bedrock, else undefined (no
 * default tier model).
 */
export function tierDefaultsProvider(
  env: Readonly<Record<string, string | undefined>>,
): "openrouter" | "bedrock" | undefined {
  if (choosesOpenRouter(env)) return "openrouter"
  return env.MODEL_PROVIDER?.trim() === "bedrock" ? "bedrock" : undefined
}

/**
 * The fast tier model on Bedrock when `MODEL_FAST_NAME` is not set: a model
 * that a new AWS account can call.
 */
export const BEDROCK_DEFAULT_FAST_MODEL = "openai.gpt-oss-120b-1:0"

/**
 * The model settings that `env` must set, because the chosen provider has
 * no default for them, in the order of the docs. Each provider needs
 * `MODEL_PROVIDER`. OpenRouter and Bedrock have default tier models. Another
 * provider (an OpenAI-compatible API, Azure) needs `MODEL_PROVIDER_URL` and
 * `MODEL_FAST_NAME`. The model settings check of the backend raises its
 * issues from it, the backend and the worker log it at start, and the env
 * contract test applies it to Compose.
 */
export function missingModelSettings(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const kind = env.MODEL_PROVIDER?.trim()
  if (!kind) return ["MODEL_PROVIDER"]
  if (tierDefaultsProvider(env)) return []
  const missing: string[] = []
  if (!modelProviderUrl(kind, env.MODEL_PROVIDER_URL))
    missing.push("MODEL_PROVIDER_URL")
  if (!env.MODEL_FAST_NAME?.trim()) missing.push("MODEL_FAST_NAME")
  return missing
}

/**
 * The geography of the Bedrock inference profiles of an AWS Region (the
 * prefix of a profile id, as in `us.openai.gpt-6.1-terra`), or undefined
 * for a Region outside these geographies. A geographic profile can process
 * a request in another Region of the same geography only.
 */
function bedrockGeography(region: string): string | undefined {
  if (region.startsWith("us-gov-")) return "us-gov"
  if (region.startsWith("us-")) return "us"
  if (region.startsWith("eu-")) return "eu"
  if (region.startsWith("ap-")) return "apac"
  return undefined
}

/**
 * The geography of `region` whose inference profiles serve Cohere Embed v4
 * and Amazon Nova 2 Lite (`us`, `eu`), or undefined. A profile of a
 * geography can process a request in another Region of the same geography.
 */
export function bedrockProfileGeography(
  region: string,
): "us" | "eu" | undefined {
  const geography = bedrockGeography(region)
  return geography === "us" || geography === "eu" ? geography : undefined
}

/**
 * The Bedrock embedding model of the knowledge plane in `region`: Cohere
 * Embed v4 through the profile of the geography, else Titan Text Embeddings
 * V2 in the Region. Bedrock has no other geographic profile of Cohere Embed
 * v4, and its global profile can process the text in any commercial Region.
 */
export function bedrockPlaneEmbeddingModel(region: string): string {
  const geography = bedrockProfileGeography(region)
  return geography
    ? `${geography}.cohere.embed-v4:0`
    : "amazon.titan-embed-text-v2:0"
}

/**
 * The default Bedrock vision model of the knowledge plane in `region`, when
 * `MODEL_VISION_NAME` is not set. It is Amazon Nova 2 Lite through the
 * profile of the geography, because a new AWS account can call it (CTX-1746;
 * GPT-6.1 Terra answers 403 there). In another geography, it is GPT-6.1 Terra
 * through the geographic profile of the Region, and outside these
 * geographies the model id of the Region. It is never a global profile.
 */
export function bedrockVisionModel(region: string): string {
  const novaGeography = bedrockProfileGeography(region)
  if (novaGeography) return `${novaGeography}.amazon.nova-2-lite-v1:0`
  const geography = bedrockGeography(region)
  return `${geography ? `${geography}.` : ""}openai.gpt-6.1-terra`
}

/**
 * The first reason why these settings cannot serve the knowledge plane, or
 * undefined when they can:
 * - `no-provider`: no `MODEL_PROVIDER`.
 * - `unsupported-provider`: a `MODEL_PROVIDER` with no plane models
 *   (`azure`).
 * - `bad-url`: `openai-like` with no `MODEL_PROVIDER_URL`, or a
 *   `MODEL_PROVIDER_URL` that is not an HTTP(S) URL.
 * - `no-api-key`: `openrouter` or `openai-like` with no
 *   `MODEL_PROVIDER_API_KEY`.
 * - `no-region`: `bedrock` with no AWS region (`MODEL_BEDROCK_AWS_REGION`,
 *   `AWS_REGION` or `AWS_DEFAULT_REGION`).
 * - `no-decision-model`: the decision settings reach no decision model.
 *   With model settings that choose OpenRouter, the default is Jev with
 *   these settings. Each other install must set `DECISION_MODEL_PROVIDER`
 *   and `DECISION_MODEL_API_KEY`, and another `DECISION_MODEL_PROVIDER`
 *   needs its own `DECISION_MODEL_API_KEY`.
 * - `allowlist-without-jev`: the decision model is Jev on OpenRouter, and
 *   `MODEL_PROVIDER_ALLOWLIST` does not allow the provider of Jev.
 */
export function knowledgePlaneSettingsProblem(
  env: Readonly<Record<string, string | undefined>>,
):
  | "no-provider"
  | "unsupported-provider"
  | "bad-url"
  | "no-api-key"
  | "no-region"
  | "no-decision-model"
  | "allowlist-without-jev"
  | undefined {
  const kind = env.MODEL_PROVIDER?.trim()
  if (!kind) return "no-provider"
  if (kind === "bedrock") {
    if (
      !(
        env.MODEL_BEDROCK_AWS_REGION?.trim() ||
        env.AWS_REGION?.trim() ||
        env.AWS_DEFAULT_REGION?.trim()
      )
    )
      return "no-region"
  } else if (kind === "openrouter" || kind === "openai-like") {
    const url = modelProviderUrl(kind, env.MODEL_PROVIDER_URL) ?? ""
    let protocol: string
    try {
      protocol = new URL(url).protocol
    } catch {
      return "bad-url"
    }
    if (protocol !== "https:" && protocol !== "http:") return "bad-url"
    if (!env.MODEL_PROVIDER_API_KEY?.trim()) return "no-api-key"
  } else return "unsupported-provider"
  const openRouter = choosesOpenRouter(env)
  const decisionProvider =
    env.DECISION_MODEL_PROVIDER?.trim() || (openRouter ? "openrouter" : "")
  if (
    !decisionProvider ||
    (!env.DECISION_MODEL_API_KEY?.trim() &&
      (decisionProvider !== "openrouter" || !openRouter))
  )
    return "no-decision-model"
  if (decisionProvider !== "openrouter") return undefined
  const decisionModel = env.DECISION_MODEL_NAME?.trim()
  const allowlist = env.MODEL_PROVIDER_ALLOWLIST?.trim()
  if (
    (!decisionModel || decisionModel.startsWith(`${JEV_PROVIDER}/`)) &&
    allowlist &&
    !allowlist.split(",").some((slug) => slug.trim() === JEV_PROVIDER)
  )
    return "allowlist-without-jev"
  return undefined
}
