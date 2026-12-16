import type { AttributeValue } from "@opentelemetry/api"
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base"

/** The model cost of one organization in one hour and stage. */
export type ModelCost = {
  orgId: string
  /** The start of the hour, in milliseconds since the epoch. */
  hour: number
  stage: string
  usd: number
}

const HOUR_MS = 60 * 60 * 1000

const pending = new Map<string, ModelCost>()

/** Add a cost to the costs that wait for the writer. */
export function addModelCost(cost: ModelCost): void {
  const key = JSON.stringify([cost.orgId, cost.hour, cost.stage])
  const sum = pending.get(key)
  if (sum) sum.usd += cost.usd
  else pending.set(key, { ...cost })
}

/**
 * Take the costs that wait. The caller writes them, or adds them again. They
 * have one order in each process: two processes that write the same rows at
 * the same time then wait for each other and do not deadlock.
 */
export function takeModelCosts(): ModelCost[] {
  const costs = [...pending]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, cost]) => cost)
  pending.clear()
  return costs
}

/**
 * The stage of a span with a cost. The HyperDX table "Cost by organization"
 * (factory `machines/observability`) uses the same names. Another span keeps
 * its own name, so a new kind of model call counts with no change here.
 */
function stageOf(spanName: string): string {
  if (spanName === "ingestion.model_call") return "ingestion"
  if (spanName === "embeddings.embedTexts") return "embeddings"
  if (spanName === "knowledge.projection.apply") return "vision"
  if (spanName.startsWith("generation #")) return "chat"
  return spanName
}

function usdOf(value: AttributeValue | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/**
 * Adds the cost of each ended model call span to its organization. Each model
 * call puts its cost on a span, so this one place sees them all. It only adds
 * in memory: the model call does not wait for the database.
 *
 * The vision calls of the knowledge projection have no span of their own: the
 * projection span holds their cost. A summary span of a chat turn repeats the
 * cost of its calls, so it does not count.
 */
export class ModelCostSpanProcessor implements SpanProcessor {
  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    const { attributes } = span
    const orgId = attributes["ctxpipe.org.id"]
    if (typeof orgId !== "string" || attributes["ctxpipe.gen_ai.summary"])
      return
    const usd =
      usdOf(attributes["gen_ai.usage.cost"]) +
      usdOf(attributes["ctxpipe.knowledge.vision_cost_usd"])
    if (usd <= 0) return
    const startedMs = span.startTime[0] * 1000
    addModelCost({
      orgId,
      hour: startedMs - (startedMs % HOUR_MS),
      stage: stageOf(span.name),
      usd,
    })
  }

  shutdown(): Promise<void> {
    return Promise.resolve()
  }

  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
}
