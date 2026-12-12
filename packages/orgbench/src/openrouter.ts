import { z } from "zod"

import type { JudgeModel } from "./judge.ts"
import { scrub } from "./scrub.ts"
import { SetupError } from "./twin.ts"

/** A Claude call did not use the Anthropic key of the account (BYOK). */
export class NotByokError extends Error {}

const replySchema = z.object({
  choices: z.array(
    z.object({ message: z.object({ content: z.string().nullish() }) }),
  ),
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
const RESERVE_USD = 0.25

/**
 * The model client of the judge: one chat call for each model of the panel,
 * through OpenRouter, with a spend cap over all calls.
 *
 * A Claude model goes only to Anthropic, with the Anthropic key of the
 * account (BYOK, ADR-075, revision of 2026-11-29). Each other model goes
 * only to the providers of MODEL_PROVIDER_ALLOWLIST that keep no data
 * (ADR-070). Each text is scrubbed before it goes out (ADR-072).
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
  const base = env.MODEL_PROVIDER_URL || "https://openrouter.ai/api/v1"
  let spentUsd = 0

  const askJson: JudgeModel["askJson"] = async (input) => {
    if (spentUsd + RESERVE_USD > capUsd)
      throw new Error(`The judge stopped at its spend cap of $${capUsd}.`)
    const claude = input.model.startsWith("anthropic/")
    const response = await send(`${base}/chat/completions`, key, {
      model: input.model,
      messages: [{ role: "user", content: scrub(input.content) }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: input.name,
          strict: true,
          schema: z.toJSONSchema(input.schema),
        },
      },
      provider: claude
        ? {
            data_collection: "deny",
            order: ["anthropic"],
            allow_fallbacks: false,
          }
        : { data_collection: "deny", zdr: true, only: providers },
    })
    // The answer of an error can echo the input, so the message leaves it out.
    if (!response.ok)
      throw new Error(
        `OpenRouter answered ${response.status} for ${input.model}.`,
      )
    const reply = replySchema.parse(await response.json())
    const { is_byok, cost, cost_details } = reply.usage ?? {}
    // With BYOK, `cost` is only the fee of OpenRouter.
    const upstream = is_byok ? cost_details?.upstream_inference_cost : undefined
    spentUsd +=
      cost == null && upstream == null
        ? RESERVE_USD
        : (cost ?? 0) + (upstream ?? 0)
    if (claude && (reply.provider !== "Anthropic" || is_byok !== true))
      throw new NotByokError(
        `${input.model} answered from ${reply.provider ?? "an unknown provider"}${is_byok === true ? "" : " without the Anthropic key of the account (BYOK)"}: each Claude call must use Anthropic with that key.`,
      )
    return input.schema.parse(
      JSON.parse(reply.choices[0]?.message.content ?? ""),
    )
  }
  return {
    model: { askJson, scrub: async (text) => scrub(text) },
    spentUsd: () => spentUsd,
  }
}

/**
 * Send one request. A connection that fails, or a 429, is tried again: at
 * most three tries in all.
 */
async function send(url: string, key: string, body: unknown) {
  for (let attempt = 1; ; attempt++) {
    let wait = attempt * 2
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(300_000),
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      if (response.status !== 429 || attempt >= 3) return response
      const seconds = Number(response.headers.get("retry-after") ?? wait)
      if (!(seconds <= 60)) return response
      wait = seconds
    } catch (error) {
      if (
        attempt >= 3 ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        throw error
    }
    await new Promise((resolve) => setTimeout(resolve, wait * 1_000))
  }
}
