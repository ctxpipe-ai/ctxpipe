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
 * through OpenRouter, with a spend cap over all calls. It is a plain client,
 * as `askJson` of the evals is: no text adapter of TanStack AI gives the
 * upstream provider of an answer, and the BYOK check reads it.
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
    // The reserve counts until the cost of the call is known.
    spentUsd += RESERVE_USD
    const claude = input.model.startsWith("anthropic/")
    if (claude && env.ANTHROPIC_API_KEY) {
      const answer = await askAnthropic(
        env.ANTHROPIC_API_KEY,
        input.model,
        scrub(input.content),
        input.schema,
      )
      spentUsd += answer.usd - RESERVE_USD
      if (answer.status !== 200)
        throw new Error(
          `Anthropic answered ${answer.status} for ${input.model}.`,
        )
      return input.schema.parse(JSON.parse(answer.value))
    }
    const headers = { authorization: `Bearer ${key}` }
    const response = await send(
      "https://openrouter.ai/api/v1/chat/completions",
      headers,
      {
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
      },
    )
    // The answer of an error can echo the input, so the message leaves it out.
    if (!response.ok) {
      // A refused call costs nothing.
      spentUsd -= RESERVE_USD
      throw new Error(
        `OpenRouter answered ${response.status} for ${input.model}.`,
      )
    }
    const reply = replySchema.parse(await response.json())
    const { is_byok, cost, cost_details } = reply.usage ?? {}
    // With BYOK, `cost` is only the fee of OpenRouter.
    const upstream = is_byok ? cost_details?.upstream_inference_cost : undefined
    if (cost != null || upstream != null)
      spentUsd += (cost ?? 0) + (upstream ?? 0) - RESERVE_USD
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

/** One call to the Messages API of Anthropic: its status, JSON text and cost. */
async function askAnthropic(
  key: string,
  model: string,
  content: string,
  schema: z.ZodType,
) {
  const jsonSchema = z.toJSONSchema(schema, {
    // The structured outputs of Anthropic refuse a range of a number.
    override: ({ jsonSchema: node }) => {
      delete node.minimum
      delete node.maximum
    },
  })
  delete jsonSchema.$schema
  const response = await send(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": key, "anthropic-version": "2023-06-01" },
    {
      // OpenRouter writes the version of a model with a dot.
      model: model.replace("anthropic/", "").replaceAll(".", "-"),
      max_tokens: 16_000,
      messages: [{ role: "user", content }],
      output_config: { format: { type: "json_schema", schema: jsonSchema } },
    },
  )
  const { status } = response
  // A refused call costs nothing.
  if (status !== 200) return { status, value: "", usd: 0 }
  const reply = z
    .object({
      content: z.array(
        z.object({ type: z.string(), text: z.string().nullish() }),
      ),
      usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
    })
    .parse(await response.json())
  return {
    status,
    value: reply.content.find((block) => block.type === "text")?.text ?? "",
    // The list price of Claude Sonnet 5.5, the Claude model of the panel.
    usd: (reply.usage.input_tokens * 2 + reply.usage.output_tokens * 10) / 1e6,
  }
}

/**
 * Send one request. A connection that fails, or a 429, is tried again: at
 * most three tries in all.
 */
async function send(
  url: string,
  headers: Record<string, string>,
  body: unknown,
) {
  for (let attempt = 1; ; attempt++) {
    let wait = attempt * 2
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(300_000),
        headers: { ...headers, "content-type": "application/json" },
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
