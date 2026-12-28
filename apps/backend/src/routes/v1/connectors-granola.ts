import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import { granolaSourceScopeSchema } from "../../domain/workspace-sources/providers/granola.js"
import {
  deleteGranolaConnection,
  getGranolaConnection,
  getGranolaConnectionConfig,
  markGranolaConnectionRevoked,
  saveGranolaConnection,
  saveGranolaWebhookSecret,
} from "../../models/granola-connector.js"
import { listConnectionSourceRows } from "../../models/workspace-sources.js"
import { getLogger } from "../../observability/logger.js"
import {
  GranolaStatusError,
  GranolaUnauthorizedError,
  type GranolaFolder,
  listGranolaFolders,
} from "../../services/granola/client.js"
import { GRANOLA_SIGNING_SECRET_PATTERN } from "../../services/granola/signature.js"
import { GRANOLA_PROBLEMS } from "../../services/granola/workspace-source-adapter.js"

const ErrorResponseSchema = z.object({ error: z.string() })
const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: { "application/json": { schema: ErrorResponseSchema } },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Granola connection"
const RECONNECT_MESSAGE =
  "Granola does not accept the API key of this connection. Reconnect Granola."

const BUSY_MESSAGE =
  "Granola gets too many requests now. Wait one minute, then try again."

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            /** A name for the connection: the API gives no workspace name. */
            workspaceName: z
              .string()
              .trim()
              .min(1, "Enter the name of the Granola workspace")
              .max(100)
              .optional(),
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
    400: errorResponse("Granola refused the key, or the input is not valid"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
    409: errorResponse("The key reads none of the selected folders"),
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
            workspaceName: z.string(),
            /** Add a webhook with this URL in Granola. */
            webhookUrl: z.string(),
            webhookConfigured: z.boolean(),
            /** What the last sync could not read, for the user. */
            problem: z.string().nullable(),
          }),
        },
      },
      description: "The Granola connection, without secrets",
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
                GRANOLA_SIGNING_SECRET_PATTERN,
                "Paste the signing secret of the webhook. It starts with whsec_",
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

const foldersRoute = createRoute({
  method: "get",
  path: "/folders",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                /** The parent of a subfolder, else null. */
                parentId: z.string().nullable(),
              }),
            ),
          }),
        },
      },
      description:
        "The folders that the API key can read, for the scope picker",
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

/** The answers of Granola to a key that ctxpipe cannot use. */
const KEY_REFUSALS: Record<number, string | undefined> = {
  401: "Granola does not accept this API key. Check that it is active and that you copied all of it, then paste it again.",
  403: GRANOLA_PROBLEMS.access,
  404: "This API key cannot list folders. Use a workspace API key.",
  429: BUSY_MESSAGE,
}

/**
 * True when the sources of the connection select folders, and the new key can
 * read none of them. Granola has no request that names the workspace of a key.
 */
async function isKeyOfAnotherWorkspace(input: {
  orgId: string
  connectionId: string
  folders: readonly GranolaFolder[]
}): Promise<boolean> {
  const readable = new Set(input.folders.map(({ id }) => id))
  const selected = (await listConnectionSourceRows(input)).flatMap((row) => {
    const scope = granolaSourceScopeSchema.safeParse(row.source.scope)
    return scope.success ? scope.data.folders : []
  })
  return selected.length > 0 && !selected.some((id) => readable.has(id))
}

/** A readable reason for the setup form, without the text that failed. */
const inputError = (error: z.ZodError) => ({
  error: error.issues[0]?.message ?? "Check the input",
})

/**
 * Org-admin routes of the Granola connector (ADR-092). The connection
 * holds auth only; each Workspace selects its folders in its sources.
 */
export const granolaConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(
    connectRoute,
    async (c) => {
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Unauthorized" }, 401)
      const body = c.req.valid("json")
      const { connectionId, workspaceName } = body
      const target = connectionId
        ? { connectionId }
        : workspaceName
          ? { workspaceName }
          : null
      if (!target)
        return c.json({ error: "Enter the name of the Granola workspace" }, 400)
      if (
        connectionId &&
        !(await getGranolaConnectionConfig(orgId, connectionId))
      )
        return c.json({ error: UNKNOWN_CONNECTION }, 404)

      let folders: GranolaFolder[]
      try {
        folders = await listGranolaFolders(body.apiKey, { interactive: true })
      } catch (error) {
        const refusal =
          error instanceof GranolaStatusError
            ? KEY_REFUSALS[error.status]
            : undefined
        if (!refusal) throw error
        return c.json({ error: refusal }, 400)
      }
      if (
        connectionId &&
        (await isKeyOfAnotherWorkspace({ orgId, connectionId, folders }))
      )
        return c.json(
          {
            error:
              "This API key can read none of the folders that your Workspaces use. Use a key of the same Granola workspace, or add a new connection.",
          },
          409,
        )
      const savedId = await saveGranolaConnection({
        orgId,
        env: c.var.env,
        apiKey: body.apiKey,
        target,
      })
      if (!savedId) return c.json({ error: UNKNOWN_CONNECTION }, 404)
      // A reconnect syncs at once: the sources missed each change since the
      // key stopped. The key is saved, so a failed enqueue is not an error for
      // the user, and the daily sync still runs.
      if (connectionId)
        await enqueueConnectionSourcesSync({
          orgId,
          connectionId: savedId,
          provider: "granola",
          manual: true,
        }).catch((error: unknown) =>
          getLogger().warn("granola_reconnect_sync_failed", {
            connectionId: savedId,
            error: formatUnknownError(error),
          }),
        )
      return c.json({ connectionId: savedId }, 200)
    },
    (result, c) =>
      result.success ? undefined : c.json(inputError(result.error), 400),
  )
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getGranolaConnectionConfig(orgId, connectionId)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: connection.status,
        workspaceName: connection.workspaceName,
        webhookUrl: `${c.var.env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/granola/${connectionId}`,
        webhookConfigured: Boolean(connection.webhookSecretEnc),
        problem: connection.syncProblem
          ? GRANOLA_PROBLEMS[connection.syncProblem]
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
      const saved = await saveGranolaWebhookSecret({
        orgId,
        connectionId: body.connectionId,
        env: c.var.env,
        webhookSecret: body.webhookSecret,
      })
      return saved
        ? c.body(null, 204)
        : c.json({ error: UNKNOWN_CONNECTION }, 404)
    },
    (result, c) =>
      result.success ? undefined : c.json(inputError(result.error), 400),
  )
  .openapi(foldersRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getGranolaConnection(
      orgId,
      connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const items = await listGranolaFolders(connection.apiKey, {
        interactive: true,
      })
      return c.json({ items }, 200)
    } catch (error) {
      if (error instanceof GranolaUnauthorizedError) {
        await markGranolaConnectionRevoked({
          orgId,
          connectionId,
          apiKeyEnc: connection.apiKeyEnc,
        })
        return c.json({ error: RECONNECT_MESSAGE }, 400)
      }
      if (error instanceof GranolaStatusError && error.status === 403)
        return c.json({ error: GRANOLA_PROBLEMS.access }, 400)
      if (error instanceof GranolaStatusError && error.status === 429)
        return c.json({ error: BUSY_MESSAGE }, 400)
      throw error
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteGranolaConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
