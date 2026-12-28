import type { OpenAPIHono } from "@hono/zod-openapi"
import type { Context } from "hono"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import { GRANOLA_WEBHOOK_EVENTS } from "../../../domain/workspace-sources/providers/granola.js"
import { SOURCE_SYNC_WINDOW_MS } from "../../../domain/workspace-sources/sync-events.js"
import { getGranolaWebhookTarget } from "../../../models/granola-connector.js"
import { getLogger } from "../../../observability/logger.js"
import {
  isRecentGranolaDelivery,
  verifyGranolaWebhookSignature,
} from "../../../services/granola/signature.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

/**
 * The admin adds this webhook in Granola, and each webhook has its own signing
 * secret, so the URL names the connection (ADR-092). An event holds no content.
 * The route reads only the event name: the sync reads the notes from the API.
 */
async function handleGranolaWebhook(c: Context<AppEnv>) {
  const connectionId = c.req.param("connectionId") ?? ""
  const headers = {
    id: c.req.header("webhook-id"),
    timestamp: c.req.header("webhook-timestamp"),
    signature: c.req.header("webhook-signature"),
  }
  if (!isRecentGranolaDelivery(headers))
    return c.json({ error: "Unauthorized" }, 401)
  const rawBody = Buffer.from(await c.req.arrayBuffer())
  const target = await getGranolaWebhookTarget(connectionId, c.var.env)
  if (
    !target?.webhookSecret ||
    !verifyGranolaWebhookSignature({
      ...headers,
      rawBody,
      secret: target.webhookSecret,
    })
  )
    return c.json({ error: "Unauthorized" }, 401)
  noteResolvedWebhookConnections([{ orgId: target.orgId, id: connectionId }])

  let event: unknown
  try {
    event = (JSON.parse(rawBody.toString("utf8")) as { event_type?: unknown })
      ?.event_type
  } catch {
    event = undefined
  }
  if (
    target.status !== "installed" ||
    !GRANOLA_WEBHOOK_EVENTS.some((name) => name === event)
  )
    return c.body(null, 200)

  // ADR-050: one sources sync of the connection at the end of the window. A
  // later event in the same window has the same key and queues nothing. A
  // failed enqueue returns 5xx, so Granola sends the event again.
  const windowStart =
    Math.floor(Date.now() / SOURCE_SYNC_WINDOW_MS) * SOURCE_SYNC_WINDOW_MS
  try {
    await enqueueConnectionSourcesSync({
      orgId: target.orgId,
      connectionId,
      provider: "granola",
      dedupeKey: `notes:${windowStart}`,
      availableAt: new Date(windowStart + SOURCE_SYNC_WINDOW_MS),
    })
  } catch (error) {
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: "granola_webhook.sources", connectionId },
    )
    return c.json({ error: "Failed to enqueue Granola sync" }, 503)
  }
  return c.body(null, 200)
}

export function registerGranolaWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.post("/api/v1/webhook/granola/:connectionId", (c) =>
    handleGranolaWebhook(c),
  )
}
