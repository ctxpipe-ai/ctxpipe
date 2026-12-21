import {
  knowledgePlaneSettingsProblem,
  missingModelSettings,
} from "../../../../packages/aws-cdk/src/internal/knowledge-plane-settings.js"
import { log } from "../observability/logger.js"

/**
 * True when the model settings can serve the plane: the model provider
 * serves the plane embeddings and the vision model (OpenRouter, an
 * OpenAI-compatible API or Bedrock), and the decision settings reach a
 * decision model. The rule is
 * `knowledgePlaneSettingsProblem`, which the deployments of
 * `@ctxpipe/aws-cdk` and Compose also pass (the env contract test). The
 * projection and the start log of the worker use it.
 */
export function planeModelsReachable(): boolean {
  return knowledgePlaneSettingsProblem(process.env) === undefined
}

/**
 * Logs one error at the start of the worker when the model settings cannot
 * serve the plane. No Workspace of such an install becomes ready (the
 * projection checks the same settings), so its knowledge reads give
 * `workspace_not_ready`.
 */
export function checkKnowledgePlaneModelSettings(): void {
  const problem = knowledgePlaneSettingsProblem(process.env)
  if (!problem) return
  log.error({
    step: "knowledge_plane.model_settings",
    problem,
    message:
      "The knowledge plane needs a MODEL_PROVIDER: openrouter, openai-like with MODEL_PROVIDER_URL, or bedrock with an AWS region (the embedding and image models), with MODEL_PROVIDER_API_KEY except on bedrock. It also needs a decision model: DECISION_MODEL_PROVIDER and DECISION_MODEL_API_KEY. Only model settings that choose OpenRouter can omit them, and then the decision model is Jev. A MODEL_PROVIDER_ALLOWLIST must include typesafe when the decision model is Jev. Without them, no Workspace becomes ready on the plane, and the knowledge tools give workspace_not_ready.",
  })
}

/**
 * Logs one error at the start of the backend and the worker when the model
 * settings miss a setting that the chosen provider has no default for
 * (`missingModelSettings`, CTX-2079). No model setting points at a provider
 * by default, so the operator sees the names before the first model call
 * fails.
 */
export function checkModelSettings(): void {
  const missing = missingModelSettings(process.env)
  if (missing.length === 0) return
  log.error({
    step: "model_settings.missing",
    missing,
    message: `Set ${missing.join(", ")}: the model provider has no default for them, so no model call can run. See the model configuration docs.`,
  })
}
