import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { bitbucketRepositorySchema } from "../../domain/workspace-sources/providers/bitbucket.js"
import { BITBUCKET_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { resumeConnectionSources } from "../../domain/workspace-sources/resume-sources.js"
import {
  saveBitbucketWebhookSecret,
  deleteBitbucketConnection,
  getBitbucketConnection,
  getBitbucketConnectionConfig,
  markBitbucketConnectionRevoked,
  saveBitbucketConnection,
  takeBitbucketRequest,
} from "../../models/bitbucket-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  BitbucketRateLimitError,
  BitbucketUnauthorizedError,
  listBitbucketRepositories,
  verifyBitbucketToken,
} from "../../services/bitbucket/client.js"
import { bitbucketSourceAdapter } from "../../services/bitbucket/workspace-source-adapter.js"
import { retryFailedHostRepositories } from "../../services/git/host-repositories.js"

const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
/** The repository of a pasted Bitbucket URL, or the value. */
const bitbucketPath = (value: string) => {
  const path = value.replace(/^https:\/\/([^@/]*@)?bitbucket\.org\//i, "")
  // Only a URL has a page after the repository, for example `/src/main/`.
  const name =
    path === value
      ? path
      : path.split(/[?#]/)[0]?.split("/").slice(0, 2).join("/")
  return (name ?? "").replace(/\.git$/i, "").toLowerCase()
}

const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Bitbucket connection"

const connectRoute = createRoute({
  method: "post",
  path: "/",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            // A character that a header refuses would put the token in the
            // message of the fetch error.
            accessToken: z
              .string()
              .trim()
              .max(500)
              .regex(
                /^[\x21-\x7e]+$/,
                "Paste the access token as Bitbucket shows it, with no space.",
              ),
            /**
             * A repository that the token reads, as a name or a URL. The check
             * needs no list and no account scope, so the token of one
             * repository works too.
             */
            repository: z
              .string()
              .trim()
              .max(500)
              .transform(bitbucketPath)
              .pipe(bitbucketRepositorySchema),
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
    400: errorResponse("Bitbucket refused the token, or its scopes are wrong"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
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
            /** The repository that the setup checked the token with. */
            repository: z.string(),
            /** Add a webhook with this URL in Bitbucket. */
            webhookUrl: z.string(),
            webhookConfigured: z.boolean(),
          }),
        },
      },
      description: "The Bitbucket connection, without secrets",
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
          schema: z.object({ repositories: z.array(z.string()) }),
        },
      },
      description: "The repositories of the workspace that the token reads",
    },
    400: errorResponse(
      "Bitbucket does not accept the saved token, or the hour has no request left",
    ),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const webhookSecretRoute = createRoute({
  method: "post",
  path: "/webhook-secret",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            connectionId: z.string().min(1),
            secret: z
              .string()
              .trim()
              .min(16, "Use a secret of 16 characters or more.")
              .max(500),
          }),
        },
      },
    },
  },
  responses: {
    204: { description: "The secret is saved, and the earlier one stops" },
    400: errorResponse("The secret is too short"),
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
 * Org-admin routes of the Bitbucket connector (ADR-095). The connection holds
 * auth only; each Workspace names its repositories in its sources.
 */
export const bitbucketConnectorRoutes = new OpenAPIHono<AppEnv>({
  // A readable reason for the setup form, for example a wrong repository name.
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
    const { accessToken, repository, connectionId } = c.req.valid("json")
    if (
      connectionId &&
      !(await getBitbucketConnectionConfig(orgId, connectionId))
    )
      return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // A new connection has no count yet: it starts with these requests.
    let checks = 0
    const fault = await verifyBitbucketToken(
      accessToken,
      repository,
      async () => {
        if (connectionId) return takeBitbucketRequest({ orgId, connectionId })
        checks += 1
        return true
      },
    )
    if (fault) return c.json({ error: fault }, 400)
    const savedId = await saveBitbucketConnection({
      orgId,
      env: c.var.env,
      connectionId,
      accessToken,
      repository,
      requests: checks,
    })
    if (!savedId) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // The connection is saved: a failed start must not fail the request. The
    // user can index the repository again.
    for (const start of [
      () => retryFailedHostRepositories(orgId, BITBUCKET_ORIGIN, getLogger()),
      () =>
        resumeConnectionSources({
          adapter: bitbucketSourceAdapter,
          orgId,
          connectionId: savedId,
          env: c.var.env,
        }),
    ])
      await start().catch((error: unknown) =>
        getLogger().error(
          error instanceof Error ? error : new Error(String(error)),
          { step: "bitbucket_connect.retry", connectionId: savedId },
        ),
      )
    return c.json({ connectionId: savedId }, 200)
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getBitbucketConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: config.status,
        repository: config.repository,
        webhookUrl: `${c.var.env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/bitbucket/${connectionId}`,
        webhookConfigured: config.webhookSecretEnc !== undefined,
      },
      200,
    )
  })
  .openapi(catalogRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getBitbucketConnection(
      orgId,
      connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      return c.json(
        {
          repositories: await listBitbucketRepositories(
            connection.accessToken,
            connection.repository,
            () => takeBitbucketRequest({ orgId, connectionId }),
          ),
        },
        200,
      )
    } catch (error) {
      if (error instanceof BitbucketRateLimitError)
        return c.json(
          {
            error:
              "Bitbucket gives no more requests in this hour. Try again later, or write the repositories in the source file.",
          },
          400,
        )
      if (!(error instanceof BitbucketUnauthorizedError)) throw error
      await markBitbucketConnectionRevoked({
        orgId,
        connectionId,
        accessTokenEnc: connection.accessTokenEnc,
      })
      return c.json(
        {
          error:
            "Bitbucket does not accept the saved token. Reconnect Bitbucket.",
        },
        400,
      )
    }
  })
  .openapi(webhookSecretRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const saved = await saveBitbucketWebhookSecret({
      orgId,
      env: c.var.env,
      ...c.req.valid("json"),
    })
    return saved
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteBitbucketConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
