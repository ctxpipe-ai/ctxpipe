import { chat } from "@tanstack/ai"
import { z } from "zod"

import type { Env } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { abortAfter } from "../../lib/abortAfter.js"
import { oneShotThreadId } from "../../lib/oneShotThreadId.js"
import { getOrganizationSlugByOrgId } from "../../models/organizations.js"
import { getWorkspaceById } from "../../models/workspaces.js"
import { getLogger } from "../../observability/logger.js"
import { getModel } from "../../retrieval/services/modelProvider.js"

/*
 * The parts of a capture on a mention that the chat connectors share: Slack
 * (ADR-025) and Microsoft Teams (ADR-091).
 */

/** A Workspace that got a capture, and its thread file in the app. */
export type CaptureWorkspaceLink = { name: string; url: string }

/**
 * The thread file in each Workspace, at the public origin `AUTH_BASE_URL`.
 * The link opens the file in the Workspace, where the user can edit it.
 */
export async function captureWorkspaceLinks(input: {
  orgId: string
  workspaceIds: readonly string[]
  threadPath: string
  env: Env
}): Promise<CaptureWorkspaceLink[]> {
  const orgSlug = await getOrganizationSlugByOrgId(input.orgId)
  if (!orgSlug) return []
  const origin = input.env.AUTH_BASE_URL.replace(/\/+$/, "")
  const pane = encodeURIComponent(
    `file:${encodeURIComponent(input.threadPath)}`,
  )
  const workspaces = await withOrgDbContext(input.orgId, () =>
    Promise.all(
      input.workspaceIds.map((id) => getWorkspaceById(id, input.orgId)),
    ),
  )
  return workspaces.flatMap((workspace) =>
    workspace
      ? [
          {
            name: workspace.displayName,
            url: `${origin}/${orgSlug}/ws/${workspace.slug}?pane=${pane}`,
          },
        ]
      : [],
  )
}

export function isMentionModelConfigured(env: Env): boolean {
  if (env.MODEL_PROVIDER_API_KEY?.trim()) return true
  return env.MODEL_PROVIDER === "bedrock"
}

/**
 * Whether a mention asks for a capture. A mention with no other text does.
 * With text, a model decides.
 */
export async function selectMentionIntent(input: {
  env: Env
  connectionId: string
  chat: { id: "slack" | "teams"; label: string }
  /** The text of the message without the mention of the bot. */
  text: string
}): Promise<
  | { kind: "capture" }
  | { kind: "capability" }
  | {
      kind: "failed"
      errorCode: "model_not_configured" | "capture_failed"
      error: string
    }
> {
  if (input.text.length === 0) return { kind: "capture" }
  if (!isMentionModelConfigured(input.env))
    return {
      kind: "failed",
      errorCode: "model_not_configured",
      error: "MODEL_PROVIDER is not configured",
    }
  const { id, label } = input.chat
  try {
    const { capture } = await chat({
      adapter: getModel("fast", {
        name: `${id}.mention-intent`,
        effort: "low",
        outputName: "mention_intent",
        temperature: 0,
      }),
      threadId: oneShotThreadId(`${id}.mention-intent`),
      systemPrompts: [
        `You are ctxpipe's ${label} mention agent for one thread.
Decide whether the user wants ctxpipe to capture this ${label} thread into the organization's context git repository.

Set capture to true when the user wants to persist, save, capture, snapshot, or keep this thread, including terse confirmations like "yes", "do it", or "please".
Set capture to false if the message is a question, joke, greeting, or any request that capture cannot fulfill. Do not invent answers about the repository or product.`,
      ],
      messages: [
        {
          role: "user",
          content: `The user mentioned the bot in a ${label} thread with this extra text:\n${input.text}`,
        },
      ],
      outputSchema: z.object({ capture: z.boolean() }),
      abortController: abortAfter(30_000),
      stream: false,
    })
    return capture ? { kind: "capture" } : { kind: "capability" }
  } catch (error) {
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: `${id}_mention_agent.invoke`, connectionId: input.connectionId },
    )
    return {
      kind: "failed",
      errorCode: "capture_failed",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
