import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { claudeSourceScopeSchema } from "../../domain/workspace-sources/providers/claude.js"
import {
  deleteClaudeConnection,
  getClaudeConnection,
  getClaudeConnectionConfig,
  markClaudeConnectionRevoked,
  saveClaudeConnection,
} from "../../models/claude-connector.js"
import { listConnectionSourceRows } from "../../models/workspace-sources.js"
import { getLogger } from "../../observability/logger.js"
import {
  CLAUDE_CATALOG_PAGES,
  ClaudeApiOffError,
  ClaudeKeyError,
  ClaudeRateLimitedError,
  listClaudeArtifacts,
} from "../../services/claude/client.js"
import { resumeClaudeSources } from "../../services/claude/resume-sources.js"

const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Claude connection"

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            // The prefix tells the kind of a key:
            // https://platform.claude.com/docs/en/manage-claude/compliance-api-access#check-your-key-s-scopes
            apiKey: z
              .string()
              .trim()
              .max(500)
              .regex(
                /^sk-ant-api01-[\w-]+$/,
                "Paste a Compliance Access Key. It starts with sk-ant-api01-. A Claude API key (sk-ant-api03-) or a Console Admin API key (sk-ant-admin01-) does not work.",
              ),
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
    400: errorResponse("Claude refused the key, or the key lacks the scope"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The key is for another Claude organization"),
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
          schema: z.object({ status: z.enum(["installed", "revoked"]) }),
        },
      },
      description: "The Claude connection, without secrets",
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
            /** The organizations that share an artifact with all members. */
            organizations: z.array(
              z.object({
                id: z.string(),
                artifacts: z.array(
                  z.object({ id: z.string(), name: z.string() }),
                ),
              }),
            ),
            /** False when Claude has more artifacts than ctxpipe read. */
            complete: z.boolean(),
          }),
        },
      },
      description: "The shared artifacts, for the scope picker",
    },
    400: errorResponse("Claude refuses the key or the request"),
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

/** What an admin can do about an error of Claude, or null for another error. */
function adminMessage(error: unknown): string | null {
  if (error instanceof ClaudeKeyError)
    return error.reason === "scope"
      ? "The key does not have the scope read:compliance_user_data. The scopes of a key cannot change, so create a new key."
      : "Claude does not accept this key. Check that you copied all of it, and that it is not deleted or disabled."
  if (error instanceof ClaudeApiOffError)
    return "Claude refuses the list of artifacts. Turn on the Compliance API for the organization, and check that the key is for that organization."
  if (error instanceof ClaudeRateLimitedError)
    return "Claude has too many requests now. Try again in one minute."
  return null
}

/** The organizations that the sources of a connection use. */
async function sourceOrganizations(orgId: string, connectionId: string) {
  const rows = await listConnectionSourceRows({ orgId, connectionId })
  return [
    ...new Set(
      rows.flatMap(
        ({ source }) =>
          claudeSourceScopeSchema.safeParse(source.scope).data?.organization ??
          [],
      ),
    ),
  ]
}

/**
 * Org-admin routes of the Claude connector (ADR-093). The connection holds
 * auth only; each Workspace selects its artifacts in its sources.
 */
export const claudeConnectorRoutes = new OpenAPIHono<AppEnv>({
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
    const { apiKey, connectionId } = c.req.valid("json")
    if (connectionId && !(await getClaudeConnectionConfig(orgId, connectionId)))
      return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const organizations = connectionId
      ? await sourceOrganizations(orgId, connectionId)
      : []
    try {
      const list = await listClaudeArtifacts({
        apiKey,
        organizations,
        interactivePages: 1,
      })
      if (organizations.length && list.complete && !list.organizations.size)
        return c.json(
          {
            error:
              "This key gives no artifact of the Claude organizations that the sources of this connection use. Paste a key of the same organization, or add a new connection.",
          },
          409,
        )
    } catch (error) {
      const message = adminMessage(error)
      if (!message) throw error
      return c.json({ error: message }, 400)
    }
    const saved = await saveClaudeConnection({
      orgId,
      env: c.var.env,
      connectionId,
      apiKey,
    })
    if (!saved) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // The connection is saved: a failed start must not fail the request. The
    // daily sync reads the sources again. A new connection has no source.
    if (connectionId)
      await resumeClaudeSources({ orgId, connectionId }).catch(
        (error: unknown) =>
          getLogger().error(
            error instanceof Error ? error : new Error(String(error)),
            { step: "claude_connect.resume", connectionId },
          ),
      )
    return c.json({ connectionId: saved }, 200)
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getClaudeConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json({ status: config.status }, 200)
  })
  .openapi(catalogRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getClaudeConnection(orgId, connectionId, c.var.env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const { pages, complete } = await listClaudeArtifacts({
        apiKey: connection.apiKey,
        interactivePages: CLAUDE_CATALOG_PAGES,
      })
      const organizations = new Map<
        string,
        Array<{ id: string; name: string }>
      >()
      for (const { artifacts } of pages)
        for (const { id, name, organization } of artifacts)
          organizations.set(organization, [
            ...(organizations.get(organization) ?? []),
            { id, name: name ?? "Untitled artifact" },
          ])
      return c.json(
        {
          organizations: [...organizations].map(([id, artifacts]) => ({
            id,
            artifacts: artifacts.sort((a, b) => a.name.localeCompare(b.name)),
          })),
          complete,
        },
        200,
      )
    } catch (error) {
      const message = adminMessage(error)
      if (!message) throw error
      if (!(error instanceof ClaudeKeyError))
        return c.json({ error: message }, 400)
      await markClaudeConnectionRevoked(connection)
      return c.json(
        { error: "Claude does not accept the saved key. Reconnect Claude." },
        400,
      )
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteClaudeConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
