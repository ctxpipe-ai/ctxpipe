import { createRoute, type Hook, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import {
  deleteIncidentIoConnection,
  getIncidentIoConnection,
  getIncidentIoConnectionConfig,
  markIncidentIoConnectionRevoked,
  saveIncidentIoConnection,
  saveIncidentIoWebhookSecret,
} from "../../models/incident-io-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  IncidentIoStatusError,
  IncidentIoUnauthorizedError,
  listIncidentIoSeverities,
  verifyIncidentIoApiKey,
} from "../../services/incident-io/client.js"
import { INCIDENT_IO_SIGNING_SECRET_PATTERN } from "../../services/incident-io/signature.js"
import { INCIDENT_IO_PROBLEMS } from "../../services/incident-io/workspace-source-adapter.js"

const ErrorResponseSchema = z.object({ error: z.string() })
const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: { "application/json": { schema: ErrorResponseSchema } },
  description,
})
const UNKNOWN_CONNECTION = "Unknown incident.io connection"
const RECONNECT_MESSAGE =
  "incident.io does not accept the API key of this connection. Reconnect incident.io."

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            // It goes into a header, and the error of a bad header value
            // quotes the value.
            apiKey: z
              .string()
              .trim()
              .max(500)
              .regex(/^[\x21-\x7e]+$/, "Paste the API key with no space in it"),
            /** Set to replace the key of this connection (a reconnect). */
            connectionId: z.string().min(1).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ connectionId: z.string() }) },
      },
      description: "The connection is created, or its key is replaced",
    },
    400: errorResponse("incident.io refused the key, or its permissions"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The connection is for another organization"),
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
            /** Add a webhook endpoint with this URL in incident.io. */
            webhookUrl: z.string(),
            webhookConfigured: z.boolean(),
            /** What the last sync could not read, for the user. */
            problem: z.string().nullable(),
          }),
        },
      },
      description: "The incident.io connection, without secrets",
    },
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const webhookSecretRoute = createRoute({
  method: "put",
  path: "/webhook-secret",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            connectionId: z.string().min(1),
            webhookSecret: z
              .string()
              .trim()
              .max(500)
              .regex(
                INCIDENT_IO_SIGNING_SECRET_PATTERN,
                "Paste the signing secret of the webhook endpoint. It starts with whsec_",
              ),
          }),
        },
      },
    },
  },
  responses: {
    204: { description: "The signing secret is saved" },
    400: errorResponse("The text is not a signing secret"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const severitiesRoute = createRoute({
  method: "get",
  path: "/severities",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            items: z.array(z.object({ id: z.string(), name: z.string() })),
          }),
        },
      },
      description: "The severities of the organization, for the scope picker",
    },
    400: errorResponse(RECONNECT_MESSAGE),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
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

/** A readable reason for the setup form, without the text that failed. */
const readableInputError: Hook<
  unknown,
  AppEnv,
  string,
  Response | undefined
> = (result, c) =>
  result.success
    ? undefined
    : c.json(
        { error: result.error.issues[0]?.message ?? "Check the input" },
        400,
      )

/**
 * Org-admin routes of the incident.io connector (ADR-088). The connection
 * holds auth only; each Workspace selects its severities in its sources.
 */
export const incidentIoConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(
    connectRoute,
    async (c) => {
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Unauthorized" }, 401)
      const body = c.req.valid("json")
      const access = await verifyIncidentIoApiKey(body.apiKey)
      if (!access.ok) return c.json({ error: access.error }, 400)
      const saved = await saveIncidentIoConnection({
        orgId,
        env: c.var.env,
        connectionId: body.connectionId,
        organizationSlug: access.organizationSlug,
        apiKey: body.apiKey,
      })
      if (!saved.ok)
        return saved.status === 404
          ? c.json({ error: UNKNOWN_CONNECTION }, 404)
          : c.json(
              {
                error:
                  "This connection is for another incident.io organization. Add a new connection for it.",
              },
              409,
            )
      // A reconnect syncs at once: the sources missed each change since the
      // key stopped. The key is saved, so a failed enqueue is not an error for
      // the user, and the daily sync still runs.
      if (body.connectionId)
        await enqueueConnectionSourcesSync({
          orgId,
          connectionId: saved.connectionId,
          provider: "incident-io",
          manual: true,
        }).catch((error: unknown) =>
          getLogger().warn("incident_io_reconnect_sync_failed", {
            connectionId: saved.connectionId,
            error: formatUnknownError(error),
          }),
        )
      return c.json({ connectionId: saved.connectionId }, 200)
    },
    readableInputError,
  )
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getIncidentIoConnectionConfig(orgId, connectionId)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: connection.status,
        organizationSlug: connection.organizationSlug,
        webhookUrl: `${c.var.env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/incident-io/${connectionId}`,
        webhookConfigured: Boolean(connection.webhookSecretEnc),
        problem: connection.syncProblem
          ? INCIDENT_IO_PROBLEMS[connection.syncProblem]
          : null,
      },
      200,
    )
  })
  .openapi(
    webhookSecretRoute,
    async (c) => {
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Unauthorized" }, 401)
      const body = c.req.valid("json")
      const saved = await saveIncidentIoWebhookSecret({
        orgId,
        connectionId: body.connectionId,
        env: c.var.env,
        webhookSecret: body.webhookSecret,
      })
      return saved
        ? c.body(null, 204)
        : c.json({ error: UNKNOWN_CONNECTION }, 404)
    },
    readableInputError,
  )
  .openapi(severitiesRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getIncidentIoConnection(
      orgId,
      connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const severities = await listIncidentIoSeverities(connection.apiKey, {
        interactive: true,
      })
      return c.json(
        { items: severities.map(({ id, name }) => ({ id, name })) },
        200,
      )
    } catch (error) {
      if (error instanceof IncidentIoUnauthorizedError) {
        await markIncidentIoConnectionRevoked({
          orgId,
          connectionId,
          apiKeyEnc: connection.apiKeyEnc,
        })
        return c.json({ error: RECONNECT_MESSAGE }, 400)
      }
      if (error instanceof IncidentIoStatusError && error.status === 403)
        return c.json({ error: INCIDENT_IO_PROBLEMS.permission }, 400)
      throw error
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteIncidentIoConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
