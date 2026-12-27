import type { OpenAPIHono } from "@hono/zod-openapi"
import type { Context } from "hono"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import { INCIDENT_IO_WEBHOOK_EVENTS } from "../../../domain/workspace-sources/providers/incident-io.js"
import { SOURCE_SYNC_WINDOW_MS } from "../../../domain/workspace-sources/sync-events.js"
import { getIncidentIoWebhookTarget } from "../../../models/incident-io-connector.js"
import { getLogger } from "../../../observability/logger.js"
import {
  isRecentIncidentIoDelivery,
  verifyIncidentIoWebhookSignature,
} from "../../../services/incident-io/signature.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

/**
 * The admin adds this webhook endpoint in incident.io, and each endpoint has
 * its own signing secret, so the URL names the connection (ADR-088). The
 * route reads only the event name. The sync reads the current data from the
 * API, because incident.io does not deliver events in order.
 */
async function handleIncidentIoWebhook(c: Context<AppEnv>) {
  const connectionId = c.req.param("connectionId") ?? ""
  const headers = {
    id: c.req.header("webhook-id"),
    timestamp: c.req.header("webhook-timestamp"),
    signature: c.req.header("webhook-signature"),
  }
  if (!isRecentIncidentIoDelivery(headers))
    return c.json({ error: "Unauthorized" }, 401)
  const rawBody = Buffer.from(await c.req.arrayBuffer())
  const target = await getIncidentIoWebhookTarget(connectionId, c.var.env)
  if (
    !target?.webhookSecret ||
    !verifyIncidentIoWebhookSignature({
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
    !INCIDENT_IO_WEBHOOK_EVENTS.some((name) => name === event)
  )
    return c.body(null, 200)

  // ADR-050: one sources sync of the connection at the end of the window. A
  // later event in the same window has the same key and queues nothing. A
  // failed enqueue returns 5xx, so incident.io sends the event again.
  const windowStart =
    Math.floor(Date.now() / SOURCE_SYNC_WINDOW_MS) * SOURCE_SYNC_WINDOW_MS
  try {
    await enqueueConnectionSourcesSync({
      orgId: target.orgId,
      connectionId,
      provider: "incident-io",
      dedupeKey: `incidents:${windowStart}`,
      availableAt: new Date(windowStart + SOURCE_SYNC_WINDOW_MS),
    })
  } catch (error) {
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: "incident_io_webhook.sources", connectionId },
    )
    return c.json({ error: "Failed to enqueue incident.io sync" }, 503)
  }
  return c.body(null, 200)
}

export function registerIncidentIoWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.post("/api/v1/webhook/incident-io/:connectionId", (c) =>
    handleIncidentIoWebhook(c),
  )
}
