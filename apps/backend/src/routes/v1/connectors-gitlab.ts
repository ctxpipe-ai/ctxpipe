import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { GITLAB_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { resumeConnectionSources } from "../../domain/workspace-sources/resume-sources.js"
import {
  addGitlabSigningToken,
  deleteGitlabConnection,
  getGitlabConnection,
  getGitlabConnectionConfig,
  markGitlabConnectionRevoked,
  saveGitlabConnection,
} from "../../models/gitlab-connector.js"
import { getLogger } from "../../observability/logger.js"
import { retryFailedHostRepositories } from "../../services/git/host-repositories.js"
import {
  GitlabUnauthorizedError,
  listGitlabCatalog,
  verifyGitlabToken,
} from "../../services/gitlab/client.js"
import { GITLAB_SIGNING_TOKEN } from "../../services/gitlab/signature.js"
import { gitlabSourceAdapter } from "../../services/gitlab/workspace-source-adapter.js"

const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const errorResponse = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown GitLab connection"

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
                "Paste the access token as GitLab shows it, with no space.",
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
    400: errorResponse("GitLab refused the token, or its scopes are wrong"),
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
            tokenName: z.string(),
            /** The last day of the token (`YYYY-MM-DD`), or null. */
            tokenExpiresAt: z.string().nullable(),
            /** Add a webhook with this URL in GitLab. */
            webhookUrl: z.string(),
            webhookConfigured: z.boolean(),
          }),
        },
      },
      description: "The GitLab connection, without secrets",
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
            projects: z.array(z.string()),
            groups: z.array(z.string()),
          }),
        },
      },
      description:
        "The full paths of the projects and groups, for the scope picker",
    },
    400: errorResponse("GitLab does not accept the saved token"),
    401: errorResponse("Unauthorized"),
    404: errorResponse(UNKNOWN_CONNECTION),
  },
})

const signingTokenRoute = createRoute({
  method: "post",
  path: "/signing-tokens",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            connectionId: z.string().min(1),
            /** The project or group of the webhook, as a path or a URL. */
            path: z
              .string()
              .trim()
              .max(500)
              .transform((value) =>
                value
                  .replace(/^https:\/\/gitlab\.com\/(groups\/)?/i, "")
                  .replace(/\/+$/, "")
                  .replace(/\.git$/, ""),
              )
              .refine(
                (value) => /^[\w.-]+(\/[\w.-]+)*$/.test(value),
                "Give the path of the project or group in GitLab, for example acme/platform.",
              ),
            signingToken: z
              .string()
              .trim()
              .max(500)
              .regex(
                GITLAB_SIGNING_TOKEN,
                "Paste the signing token of the webhook. It starts with whsec_.",
              ),
          }),
        },
      },
    },
  },
  responses: {
    204: { description: "The signing token is added" },
    400: errorResponse("The value is not a path or not a signing token"),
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
 * Org-admin routes of the GitLab connector (ADR-085). The connection holds
 * auth only; each Workspace names its repositories in its sources.
 */
export const gitlabConnectorRoutes = new OpenAPIHono<AppEnv>({
  // A readable reason for the setup form, for example a wrong signing token.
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
    const { accessToken, connectionId } = c.req.valid("json")
    const token = await verifyGitlabToken(accessToken)
    if (!token.ok) return c.json({ error: token.error }, 400)
    const savedId = await saveGitlabConnection({
      orgId,
      env: c.var.env,
      connectionId,
      accessToken,
      tokenName: token.name,
      tokenExpiresAt: token.expiresAt,
    })
    if (!savedId) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // The connection is saved: a failed start must not fail the request. The
    // user can index the repository again.
    for (const start of [
      () => retryFailedHostRepositories(orgId, GITLAB_ORIGIN, getLogger()),
      () =>
        resumeConnectionSources({
          adapter: gitlabSourceAdapter,
          orgId,
          connectionId: savedId,
          env: c.var.env,
        }),
    ])
      await start().catch((error: unknown) =>
        getLogger().error(
          error instanceof Error ? error : new Error(String(error)),
          { step: "gitlab_connect.retry", connectionId: savedId },
        ),
      )
    return c.json({ connectionId: savedId }, 200)
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const config = await getGitlabConnectionConfig(orgId, connectionId)
    if (!config) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: config.status,
        tokenName: config.tokenName,
        tokenExpiresAt: config.tokenExpiresAt,
        webhookUrl: `${c.var.env.AUTH_BASE_URL.replace(/\/$/, "")}/api/v1/webhook/gitlab/${connectionId}`,
        webhookConfigured: config.signingTokens.length > 0,
      },
      200,
    )
  })
  .openapi(catalogRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const connection = await getGitlabConnection(orgId, connectionId, c.var.env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      return c.json(await listGitlabCatalog(connection.accessToken), 200)
    } catch (error) {
      if (!(error instanceof GitlabUnauthorizedError)) throw error
      await markGitlabConnectionRevoked({
        orgId,
        connectionId,
        accessTokenEnc: connection.accessTokenEnc,
      })
      return c.json(
        { error: "GitLab does not accept the saved token. Reconnect GitLab." },
        400,
      )
    }
  })
  .openapi(signingTokenRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const added = await addGitlabSigningToken({
      orgId,
      env: c.var.env,
      ...c.req.valid("json"),
    })
    return added
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    return (await deleteGitlabConnection(orgId, connectionId))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
