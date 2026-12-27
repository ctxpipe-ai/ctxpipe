import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { datadogSiteSchema } from "../../domain/workspace-sources/providers/datadog.js"
import {
  deleteDatadogConnection,
  getDatadogConnection,
  getDatadogConnectionConfig,
  markDatadogConnectionRevoked,
  saveDatadogConnection,
} from "../../models/datadog-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  DATADOG_BUSY,
  DatadogForbiddenError,
  DatadogRateLimitedError,
  DatadogUnauthorizedError,
  listDatadogCatalog,
  verifyDatadogAccess,
} from "../../services/datadog/client.js"
import { resumeDatadogSources } from "../../services/datadog/resume-sources.js"

const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Datadog connection"

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            site: datadogSiteSchema,
            // Datadog gives each access token one of these two prefixes.
            accessToken: z
              .string()
              .trim()
              .max(500)
              .regex(
                /^dd[ps]at_[A-Za-z0-9_-]+$/,
                "Paste an access token. It starts with ddsat_ or ddpat_. An API key or an application key does not work.",
              ),
            /** Set to replace the token of this connection (a reconnect). */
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
      description: "The connection is created, or its token is replaced",
    },
    400: errorResponse("Datadog refused the token, or a scope is missing"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The connection is for another Datadog organization"),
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
            site: datadogSiteSchema,
            organizationName: z.string(),
          }),
        },
      },
      description: "The Datadog connection, without secrets",
    },
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const catalogRoute = createRoute({
  method: "get",
  path: "/catalog",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            teams: z.array(z.string()),
            services: z.array(z.string()),
            notebooks: z.array(z.object({ id: z.number(), name: z.string() })),
            /** True when Datadog has more items than ctxpipe lists. */
            truncated: z.boolean(),
          }),
        },
      },
      description: "The teams, services, and notebooks, for the scope picker",
    },
    400: errorResponse("Datadog refuses the token, the scope, or the request"),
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

/**
 * Org-admin routes of the Datadog connector (ADR-087). The connection holds
 * auth only; each Workspace selects its content in its sources.
 */
export const datadogConnectorRoutes = new OpenAPIHono<AppEnv>({
  // A readable reason for the setup form, for example a wrong kind of key.
  defaultHook: (result, c) => {
    if (!result.success)
      return c.json(
        { error: result.error.issues[0]?.message ?? "Check the input" },
        400,
      )
    return undefined
  },
})
  .openapi(connectRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { site, accessToken, connectionId } = c.req.valid("json")
    const access = await verifyDatadogAccess({ site, accessToken })
    if (!access.ok) return c.json({ error: access.error }, 400)
    const saved = await saveDatadogConnection({
      orgId,
      env: c.var.env,
      connectionId,
      site,
      organization: access.organization,
      accessToken,
    })
    if (!saved.ok)
      return saved.status === 404
        ? c.json({ error: UNKNOWN_CONNECTION }, 404)
        : c.json(
            {
              error:
                "This connection is for another Datadog organization or site. Add a new connection for it.",
            },
            409,
          )
    // The connection is saved: a failed start must not fail the request. The
    // daily sync reads the sources again.
    await resumeDatadogSources({
      orgId,
      connectionId: saved.connectionId,
      env: c.var.env,
    }).catch((error: unknown) =>
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "datadog_connect.resume", connectionId: saved.connectionId },
      ),
    )
    return c.json({ connectionId: saved.connectionId }, 200)
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getDatadogConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: config.status,
        site: config.site,
        organizationName: config.datadogOrgName,
      },
      200,
    )
  })
  .openapi(catalogRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getDatadogConnection(
      orgId,
      connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      return c.json(await listDatadogCatalog(connection), 200)
    } catch (error) {
      if (error instanceof DatadogForbiddenError)
        return c.json(
          {
            error: `The access token does not have the scope ${error.scope}. Give it the scope, or replace the token.`,
          },
          400,
        )
      if (error instanceof DatadogRateLimitedError)
        return c.json({ error: DATADOG_BUSY }, 400)
      if (!(error instanceof DatadogUnauthorizedError)) throw error
      await markDatadogConnectionRevoked(connection)
      return c.json(
        {
          error: "Datadog does not accept the saved token. Reconnect Datadog.",
        },
        400,
      )
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteDatadogConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
