import type { OpenAPIHono } from "@hono/zod-openapi"
import type { Context } from "hono"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import { SOURCE_SYNC_WINDOW_MS } from "../../../domain/workspace-sources/sync-events.js"
import { getSentryWebhookTarget } from "../../../models/sentry-connector.js"
import { getLogger } from "../../../observability/logger.js"
import { verifySentryWebhookSignature } from "../../../services/sentry/signature.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

/**
 * The body of an `issue` event. The signature does not cover the
 * `Sentry-Hook-Resource` header, so the route reads the signed body. Only an
 * `issue` event has `data.issue`: a comment has `data.comment`, an error has
 * `data.error`, and an alert has `data.event`.
 */
const issueEventSchema = z.object({
  data: z.object({ issue: z.object({ id: z.string() }) }),
})

function isIssueEvent(rawBody: Buffer): boolean {
  try {
    return issueEventSchema.safeParse(JSON.parse(rawBody.toString("utf8")))
      .success
  } catch {
    return false
  }
}

/**
 * Each internal integration has its own client secret, so the URL names the
 * connection (ADR-084). Sentry waits one second for the answer, so the route
 * only checks the delivery and queues a sync.
 */
async function handleSentryWebhook(c: Context<AppEnv>) {
  const connectionId = c.req.param("connectionId") ?? ""
  const rawBody = Buffer.from(await c.req.arrayBuffer())
  const target = await getSentryWebhookTarget(connectionId, c.var.env)
  if (
    !target ||
    !verifySentryWebhookSignature({
      rawBody,
      signatureHeader: c.req.header("sentry-hook-signature"),
      clientSecret: target.clientSecret,
    })
  ) {
    return c.json({ error: "Unauthorized" }, 401)
  }
  noteResolvedWebhookConnections([{ orgId: target.orgId, id: connectionId }])

  if (target.status !== "installed" || !isIssueEvent(rawBody))
    return c.body(null, 200)

  // ADR-050: one sources sync of the connection at the end of the window. A
  // later event in the same window has the same key and queues nothing. A
  // failed enqueue returns 5xx; a later event or the daily sync gets the issue.
  const windowStart =
    Math.floor(Date.now() / SOURCE_SYNC_WINDOW_MS) * SOURCE_SYNC_WINDOW_MS
  try {
    await enqueueConnectionSourcesSync({
      orgId: target.orgId,
      connectionId,
      provider: "sentry",
      dedupeKey: `issues:${windowStart}`,
      availableAt: new Date(windowStart + SOURCE_SYNC_WINDOW_MS),
    })
  } catch (error) {
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      { step: "sentry_webhook.sources", connectionId },
    )
    return c.json({ error: "Failed to enqueue Sentry sync" }, 503)
  }
  return c.body(null, 200)
}

export function registerSentryWebhookRoute(app: OpenAPIHono<AppEnv>) {
  app.post(
    "/api/v1/webhook/sentry/:connectionId",
    // The body limit is in `registerWebhookRoutes`, before this handler.
    (c) => handleSentryWebhook(c),
  )
}
