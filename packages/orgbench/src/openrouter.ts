import { randomUUID } from "node:crypto"

import { type AnyTextAdapter, chat } from "@tanstack/ai"
import { createAnthropicChat } from "@tanstack/ai-anthropic"
import { createOpenRouterText } from "@tanstack/ai-openrouter"
import { z } from "zod"

import type { JudgeModel } from "./judge.ts"
import { scrub } from "./scrub.ts"
import { SetupError } from "./twin.ts"

/** A Claude call did not use the Anthropic key of the account (BYOK). */
export class NotByokError extends Error {}

/**
 * The model answered, but not in the schema. A caller can drop that one
 * draft; each other error of a call stops the command.
 */
export class OutOfSchemaError extends Error {}

/** What the judge reads of the raw answer: the adapter gives no upstream provider. */
const replySchema = z.object({
  provider: z.string().nullish(),
  usage: z
    .object({
      is_byok: z.boolean().nullish(),
      cost: z.number().nonnegative().nullish(),
      cost_details: z
        .object({ upstream_inference_cost: z.number().nonnegative().nullish() })
        .nullish(),
    })
    .nullish(),
})

/** The reserve of one call, and its cost when the answer gives none. */
export const RESERVE_USD = 0.25

/**
 * The model client of the judge: one chat call for each model of the panel,
 * through OpenRouter, with a spend cap over all calls.
 *
 * A Claude model goes only to Anthropic, with the Anthropic key of the
 * account (BYOK, ADR-075, revision of 2026-11-29). Each other model goes
 * only to the providers of MODEL_PROVIDER_ALLOWLIST that keep no data
 * (ADR-070). Each text is scrubbed before it goes out (ADR-072).
 *
 * With ANTHROPIC_API_KEY (a user with a direct Anthropic key), the Claude
 * call goes to the API of Anthropic, with no BYOK check.
 */
export function openRouterJudge(
  env: Record<string, string | undefined>,
  capUsd: number,
): { model: JudgeModel; spentUsd: () => number } {
  const key = env.MODEL_PROVIDER_API_KEY
  const providers = (env.MODEL_PROVIDER_ALLOWLIST ?? "").split(",")
  if (!key || !providers.every((slug) => /^[a-z0-9-]+$/.test(slug)))
    throw new SetupError(
      'The judge needs MODEL_PROVIDER_API_KEY (an OpenRouter key) and MODEL_PROVIDER_ALLOWLIST (OpenRouter provider slugs, for example "azure,google-vertex").',
    )
  let spentUsd = 0

  const askJson: JudgeModel["askJson"] = async (input) => {
    if (spentUsd + RESERVE_USD > capUsd)
      throw new Error(`The judge stopped at its spend cap of $${capUsd}.`)
    const content = scrub(input.content)
    const claude = input.model.startsWith("anthropic/")
    const direct = claude ? env.ANTHROPIC_API_KEY : undefined
    const adapter: AnyTextAdapter = direct
      ? anthropicAdapter(input.model, direct)
      : openRouterAdapter(input.model, key)
    let response: Response | undefined
    // The cost of the call; undefined when the answer gives none.
    let costUsd: number | undefined
    let value: unknown
    let failed = false
    try {
      value = await chat({
        adapter,
        threadId: randomUUID(),
        // Each prompt goes out once: a cache write would only cost more.
        promptCache: { retention: "none" },
        messages: [{ role: "user", content }],
        outputSchema: input.schema as z.ZodType,
        stream: false,
        debug: false,
        modelOptions: direct
          ? { max_tokens: 16_000 }
          : {
              provider: claude
                ? {
                    dataCollection: "deny",
                    order: ["anthropic"],
                    allowFallbacks: false,
                  }
                : { dataCollection: "deny", zdr: true, only: providers },
            },
        // The fetch type of Bun (the backend) has more than the call.
        wrapFetch: (next) =>
          (async (...request: Parameters<typeof fetch>) => {
            response = await send(() => next(...request))
            return response.clone()
          }) as typeof fetch,
        middleware: [
          {
            name: "judge-cost",
            onUsage: (_, usage) => {
              // The list price of Claude Sonnet 5.6, the Claude model of the panel.
              if (direct)
                costUsd =
                  (usage.promptTokens * 2 + usage.completionTokens * 10) / 1e6
            },
          },
        ],
      })
    } catch {
      failed = true
    }
    // A refused call costs nothing.
    if (response?.ok === false) costUsd = 0
    if (!direct && response?.ok) {
      const reply = replySchema.safeParse(
        await response.json().catch(() => null),
      ).data
      const { is_byok, cost, cost_details } = reply?.usage ?? {}
      // With BYOK, `cost` is only the fee of OpenRouter.
      const upstream = is_byok
        ? cost_details?.upstream_inference_cost
        : undefined
      if (cost != null || upstream != null)
        costUsd = (cost ?? 0) + (upstream ?? 0)
      if (claude && (reply?.provider !== "Anthropic" || is_byok !== true)) {
        spentUsd += costUsd ?? RESERVE_USD
        throw new NotByokError(
          `${input.model} answered from ${reply?.provider ?? "an unknown provider"}${is_byok === true ? "" : " without the Anthropic key of the account (BYOK)"}: each Claude call must use Anthropic with that key.`,
        )
      }
    }
    spentUsd += costUsd ?? RESERVE_USD
    // The error of a call can echo the input, so the message leaves it out.
    if (failed) {
      const message = `${direct ? "Anthropic" : "OpenRouter"} gave no judgment for ${input.model} (${response ? `status ${response.status}` : "no answer"}).`
      throw response?.ok ? new OutOfSchemaError(message) : new Error(message)
    }
    return input.schema.parse(value)
  }
  return {
    model: { askJson, scrub: async (text) => scrub(text) },
    spentUsd: () => spentUsd,
  }
}

function anthropicAdapter(model: string, key: string) {
  // OpenRouter writes the version of a model with a dot.
  const id = model.replace("anthropic/", "").replaceAll(".", "-")
  const adapter = createAnthropicChat(
    id as Parameters<typeof createAnthropicChat>[0],
    key,
    { maxRetries: 0 },
  )
  // The adapter does not know Claude 5.6 yet, and it forces a tool call for a
  // model that it does not know. Claude 5.6 refuses one: use structured outputs.
  Object.defineProperty(adapter, "supportsCombinedToolsAndSchema", {
    value: () => true,
  })
  return adapter
}

/**
 * The adapter with one request that does not stream, so that one JSON answer
 * holds the provider and the cost (as in `planeModels.ts` of the backend).
 */
function openRouterAdapter(model: string, key: string) {
  const adapter = createOpenRouterText(
    model as Parameters<typeof createOpenRouterText>[0],
    key,
    { retryConfig: { strategy: "none" } },
  )
  Object.defineProperties(adapter, {
    structuredOutputStream: { value: undefined },
    supportsCombinedToolsAndSchema: { value: () => false },
  })
  return adapter
}

/**
 * Send one request. A connection that fails, or a 429, is tried again: at
 * most three tries in all. Node ends a request that gets no answer in 300
 * seconds. The adapters try no call again.
 */
async function send(request: () => Promise<Response>) {
  for (let attempt = 1; ; attempt++) {
    let wait = attempt * 2
    try {
      const response = await request()
      if (response.status !== 429 || attempt >= 3) return response
      const seconds = Number(response.headers.get("retry-after") ?? wait)
      if (!(seconds <= 60)) return response
      wait = seconds
    } catch (error) {
      if (attempt >= 3) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, wait * 1_000))
  }
}
