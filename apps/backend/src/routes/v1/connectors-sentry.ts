import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import {
  deleteSentryConnection,
  getSentryConnection,
  getSentryConnectionConfig,
  markSentryConnectionRevoked,
  saveSentryConnection,
} from "../../models/sentry-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  listSentryProjects,
  SentryUnauthorizedError,
  SentryUnavailableError,
  verifySentryAccess,
} from "../../services/sentry/client.js"

const ErrorResponseSchema = z.object({ error: z.string() })
const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: { "application/json": { schema: ErrorResponseSchema } },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Sentry connection"
const UNAVAILABLE_MESSAGE = "Sentry did not answer. Try again in a minute."
const RECONNECT_MESSAGE =
  "Sentry does not accept the token of this connection. Reconnect Sentry."

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            organizationSlug: z
              .string()
              .trim()
              .regex(
                /^(?!\d+$)[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/i,
                "Use the Sentry organization slug, for example acme-inc",
              ),
            // Visible ASCII only: a header does not accept other characters.
            apiToken: z
              .string()
              .trim()
              .max(500)
              .regex(/^[!-~]+$/, "Paste the token again, with no spaces"),
            clientSecret: z
              .string()
              .trim()
              .max(500)
              .regex(
                /^[!-~]+$/,
                "Paste the client secret again, with no spaces",
              )
              // Sentry hides the secret soon after it makes the integration, so
              // a reconnect without one keeps the saved secret.
              .optional(),
            /** Set to replace the credentials of this connection (a reconnect). */
            connectionId: z.string().min(1).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ connectionId: z.string() }),
        },
      },
      description: "The connection is created, or its credentials are replaced",
    },
    400: errorResponse("Sentry refused the token or the organization"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The connection is for another Sentry organization"),
    502: errorResponse(UNAVAILABLE_MESSAGE),
  },
})

const statusRoute = createRoute({
  method: "get",
  path: "/status",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            status: z.enum(["installed", "revoked"]),
            organizationSlug: z.string(),
            /** The Webhook URL of the internal integration in Sentry. */
            webhookUrl: z.string(),
          }),
        },
      },
      description: "The Sentry connection, without secrets",
    },
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const projectsRoute = createRoute({
  method: "get",
  path: "/projects",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            items: z.array(z.object({ slug: z.string(), name: z.string() })),
            /** True when the organization has more projects than ctxpipe reads. */
            truncated: z.boolean(),
          }),
        },
      },
      description: "The projects of the organization, for the scope picker",
    },
    400: errorResponse(RECONNECT_MESSAGE),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    502: errorResponse(UNAVAILABLE_MESSAGE),
  },
})

const deleteRoute = createRoute({
  method: "delete",
  path: "/",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    204: { description: "The connection is removed" },
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

/** Logs that Sentry gave no answer. Another error goes on. */
function unavailable(error: unknown): undefined {
  if (!(error instanceof SentryUnavailableError)) throw error
  getLogger().warn("Sentry did not answer a setup request", {
    step: "sentry.setup",
    error: error.message,
  })
}

/**
 * Org-admin routes of the Sentry connector (ADR-084). The connection holds
 * auth only; each Workspace selects its projects in its sources.
 */
export const sentryConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(
    connectRoute,
    async (c) => {
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Unauthorized" }, 401)
      const body = c.req.valid("json")
      if (!body.connectionId && !body.clientSecret)
        return c.json({ error: "Paste the client secret" }, 400)
      const access = await verifySentryAccess(body).catch(unavailable)
      if (!access) return c.json({ error: UNAVAILABLE_MESSAGE }, 502)
      if (!access.ok) return c.json({ error: access.error }, 400)
      const saved = await saveSentryConnection({
        orgId,
        env: c.var.env,
        connectionId: body.connectionId,
        organizationSlug: access.organizationSlug,
        apiHost: access.apiHost,
        apiToken: body.apiToken,
        clientSecret: body.clientSecret,
      })
      if (saved.ok) {
        // The files are old after a revoke, so a reconnect syncs the sources.
        if (body.connectionId)
          await enqueueConnectionSourcesSync({
            orgId,
            connectionId: saved.connectionId,
            provider: "sentry",
            manual: true,
          })
        return c.json({ connectionId: saved.connectionId }, 200)
      }
      return saved.status === 404
        ? c.json({ error: UNKNOWN_CONNECTION }, 404)
        : c.json(
            {
              error:
                "This connection is for another Sentry organization. Add a new connection for it.",
            },
            409,
          )
    },
    // A readable reason for the setup form, for example a bad slug.
    (result, c) => {
      if (!result.success)
        return c.json(
          { error: result.error.issues[0]?.message ?? "Check the input" },
          400,
        )
      return undefined
    },
  )
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getSentryConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: config.status,
        organizationSlug: config.organizationSlug,
        webhookUrl: `${c.var.env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/sentry/${connectionId}`,
      },
      200,
    )
  })
  .openapi(projectsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getSentryConnection(orgId, connectionId, c.var.env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const { projects, truncated } = await listSentryProjects(connection)
      return c.json({ items: projects, truncated }, 200)
    } catch (error) {
      if (error instanceof SentryUnauthorizedError) {
        await markSentryConnectionRevoked({
          orgId,
          connectionId,
          apiTokenEnc: connection.apiTokenEnc,
        })
        return c.json({ error: RECONNECT_MESSAGE }, 400)
      }
      unavailable(error)
      return c.json({ error: UNAVAILABLE_MESSAGE }, 502)
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteSentryConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
