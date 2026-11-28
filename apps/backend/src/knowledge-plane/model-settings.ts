import { log } from "../observability/logger.js"
import { decisionModelSettings } from "../retrieval/jev/decision-model.js"
import { openRouterSettings } from "../retrieval/services/modelProvider.js"
import { isOpenRouterCall } from "../retrieval/services/openRouterProvider.js"

/**
 * True when the model settings reach each model of the plane. The plane
 * embeddings and the vision model go only to OpenRouter (ADR-068 decisions
 * 5 and 7; CTX-1733 moves them to TanStack AI activities), so the model
 * settings must send their calls to OpenRouter, with a key. Thus an install
 * with `MODEL_PROVIDER` `bedrock` or `azure`, with an `openai-like` URL of
 * another API, or with no key cannot serve the plane. The decision settings
 * must also give a decision model (`decisionModelSettings`). This is the one
 * check of these settings: the projection and the start log of the worker
 * use it.
 */
export function planeModelsReachable(): boolean {
  return (
    openRouterSettings() !== null &&
    isOpenRouterCall(
      process.env.MODEL_PROVIDER,
      process.env.MODEL_PROVIDER_URL,
    ) &&
    decisionModelSettings() !== null
  )
}

/**
 * Logs one error at the start of the worker when the model settings cannot
 * serve the plane. No Workspace of such an install becomes ready (the
 * projection checks the same settings), so its orgs keep the old stack.
 */
export function checkKnowledgePlaneModelSettings(): void {
  if (planeModelsReachable()) return
  log.error({
    step: "knowledge_plane.model_settings",
    message:
      "The knowledge plane needs MODEL_PROVIDER openrouter, or openai-like with a MODEL_PROVIDER_URL on openrouter.ai, and MODEL_PROVIDER_API_KEY, and a decision model: no DECISION_MODEL_PROVIDER (Jev on OpenRouter), or DECISION_MODEL_PROVIDER with DECISION_MODEL_API_KEY. Without them, no Workspace becomes ready on the plane, and the old knowledge stack answers.",
  })
}
