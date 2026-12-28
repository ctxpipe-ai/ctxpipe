import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import { snykRegionSchema } from "../../domain/workspace-sources/providers/snyk.js"
import {
  deleteSnykConnection,
  getSnykConnection,
  getSnykConnectionConfig,
  markSnykConnectionRevoked,
  type SnykConnection,
  saveSnykConnection,
} from "../../models/snyk-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  listSnykOrganizations,
  listSnykProjects,
  SNYK_BUSY,
  SnykForbiddenError,
  SnykRateLimitedError,
  SnykUnauthorizedError,
  verifySnykAccess,
} from "../../services/snyk/client.js"

const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Snyk connection"

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            region: snykRegionSchema,
            apiToken: z
              .string()
              .trim()
              .max(2_000)
              // A token goes into a header, so it has no space.
              .regex(/^[\x21-\x7e]+$/, "Paste a Snyk token, with no spaces"),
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
    400: errorResponse("Snyk refused the token, the plan, or a permission"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The connection is for another Snyk region"),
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
            region: snykRegionSchema,
            accountName: z.string(),
          }),
        },
      },
      description: "The Snyk connection, without secrets",
    },
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const listResponses = (description: string) => ({
  200: {
    content: {
      "application/json": {
        schema: z.object({
          items: z.array(z.object({ id: z.string(), name: z.string() })),
          /** True when Snyk has more items than ctxpipe reads. */
          truncated: z.boolean(),
        }),
      },
    },
    description,
  },
  400: errorResponse("Snyk refuses the token or the read"),
  401: errorResponse("Unauthorized"),
  404: errorResponse(UNKNOWN_CONNECTION),
})

const organizationsRoute = createRoute({
  method: "get",
  path: "/organizations",
  request: { query: ConnectionIdQuerySchema },
  responses: listResponses("The Snyk organizations, for the scope picker"),
})

const projectsRoute = createRoute({
  method: "get",
  path: "/projects",
  request: {
    query: ConnectionIdQuerySchema.extend({ organizationId: z.guid() }),
  },
  responses: listResponses("The projects of one Snyk organization"),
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

/** The result of a list for the picker, or the reason to show the admin. */
async function readForPicker<T>(
  connection: SnykConnection,
  list: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await list() }
  } catch (error) {
    if (error instanceof SnykRateLimitedError)
      return { ok: false, error: SNYK_BUSY }
    if (error instanceof SnykForbiddenError)
      return {
        ok: false,
        error: `Snyk refused the read of the ${error.what}. Check the permissions of the token and the plan of the organization.`,
      }
    if (!(error instanceof SnykUnauthorizedError)) throw error
    await markSnykConnectionRevoked(connection)
    return {
      ok: false,
      error: "Snyk does not accept the saved token. Reconnect Snyk.",
    }
  }
}

/**
 * Org-admin routes of the Snyk connector (ADR-096). The connection holds
 * auth only; each Workspace selects its projects in its sources.
 */
export const snykConnectorRoutes = new OpenAPIHono<AppEnv>({
  // A readable reason for the setup form.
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
    const { region, apiToken, connectionId } = c.req.valid("json")
    const access = await verifySnykAccess({ region, apiToken })
    if (!access.ok) return c.json({ error: access.error }, 400)
    const saved = await saveSnykConnection({
      orgId,
      env: c.var.env,
      connectionId,
      region,
      accountName: access.accountName,
      apiToken,
    })
    if (!saved.ok)
      return saved.status === 404
        ? c.json({ error: UNKNOWN_CONNECTION }, 404)
        : c.json(
            {
              error:
                "This connection is for another Snyk region. Add a new connection for it.",
            },
            409,
          )
    // An acceptance can end while the token does not work, so a reconnect
    // syncs at once. The connection is saved: a failed start must not fail
    // the request, because the daily sync also runs.
    if (connectionId)
      await enqueueConnectionSourcesSync({
        orgId,
        connectionId,
        provider: "snyk",
        manual: true,
      }).catch((error: unknown) =>
        getLogger().error(
          error instanceof Error ? error : new Error(String(error)),
          { step: "snyk_connect.sync", connectionId },
        ),
      )
    return c.json({ connectionId: saved.connectionId }, 200)
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getSnykConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const { status, region, accountName } = config
    return c.json({ status, region, accountName }, 200)
  })
  .openapi(organizationsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getSnykConnection(orgId, connectionId, c.var.env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const list = await readForPicker(connection, () =>
      listSnykOrganizations(connection),
    )
    return list.ok
      ? c.json(list.value, 200)
      : c.json({ error: list.error }, 400)
  })
  .openapi(projectsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId, organizationId } = c.req.valid("query")
    const connection = await getSnykConnection(orgId, connectionId, c.var.env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const list = await readForPicker(connection, () =>
      listSnykProjects(connection, organizationId),
    )
    return list.ok
      ? c.json(list.value, 200)
      : c.json({ error: list.error }, 400)
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteSnykConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
