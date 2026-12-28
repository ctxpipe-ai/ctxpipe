import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { encryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  type ForgeProvisionErrorCode,
  userMessageForProvisionError,
} from "../../lib/forge-provision-error-map.js"
import { getAtlassianUserAccessToken } from "../../models/atlassian-connector.js"
import {
  cancelJiraSetup,
  deleteJiraConnection,
  getJiraConnection,
  hasPendingJiraSetupElsewhere,
  openJiraInstall,
  openJiraSetup,
  patchJiraConnection,
} from "../../models/jira-connector.js"
import { enqueueWorkflow } from "../../openworkflow/client.js"
import { forgeProvision } from "../../openworkflow/workflows/forge-provision.js"
import {
  JiraUnauthorizedError,
  listJiraCustomFields,
  listJiraProjects,
} from "../../services/jira/client.js"
import {
  JIRA_RECONNECT_DETAIL,
  jiraApiOf,
} from "../../services/jira/workspace-source-adapter.js"

const ErrorResponseSchema = z.object({ error: z.string() })
const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const error = (description: string) => ({
  content: { "application/json": { schema: ErrorResponseSchema } },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Jira connection"
const PENDING_ELSEWHERE =
  "You have a pending Jira setup in another organization. Finish or remove it on the Connectors page of that organization, then try again."

const setupRoute = createRoute({
  method: "post",
  path: "/installation",
  request: {
    query: z.object({
      /**
       * The connection for which the user opens the Forge install now: a setup
       * or a reconnect. Without it, the route gives the draft of the user.
       */
      connectionId: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ id: z.string() }) },
      },
      description: "The Jira connection that the next install can bind",
    },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    409: error("The user has a pending Jira setup in another organization"),
  },
})

const cancelRoute = createRoute({
  method: "delete",
  path: "/installation",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    204: { description: "The empty setup is deleted, or it was already gone" },
    401: error("Unauthorized"),
    409: error("The setup has progress, so it stays"),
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
            status: z.enum(["pending", "installed", "revoked"]),
            /** This user linked an Atlassian account. */
            isLinked: z.boolean(),
            siteHost: z.string().nullable(),
            provisionStatus: z.enum(["idle", "running", "succeeded", "failed"]),
            provisionMessage: z.string().nullable(),
          }),
        },
      },
      description: "The state of the Jira connection, without secrets",
    },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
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
            projects: z.array(z.object({ key: z.string(), name: z.string() })),
            customFields: z.array(
              z.object({ id: z.string(), name: z.string() }),
            ),
          }),
        },
      },
      description: "The projects and custom fields, for the scope picker",
    },
    400: error("The Jira app is not installed, or Jira refuses it"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
  },
})

const provisionRoute = createRoute({
  method: "post",
  path: "/provision",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            connectionId: z.string().min(1),
            /** The Forge CLI gets the host, so only an Atlassian site passes. */
            siteHost: z
              .string()
              .trim()
              .toLowerCase()
              .transform((value) =>
                value.replace(/^https?:\/\//, "").replace(/\/+$/, ""),
              )
              .pipe(
                z
                  .string()
                  .regex(
                    /^[a-z0-9-]+\.atlassian\.net$/,
                    "Enter the host of a Jira Cloud site, for example example.atlassian.net",
                  ),
              ),
            forgeApiToken: z.string().trim().min(1),
            /** The email of the Atlassian account that made the token. */
            forgeOperatorEmail: z.string().trim().email(),
          }),
        },
      },
    },
  },
  responses: {
    202: { description: "The worker registers and installs the Forge app" },
    400: error("Invalid request body"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    409: error("The user has a pending Jira setup in another organization"),
  },
})

const deleteRoute = createRoute({
  method: "delete",
  path: "/",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    204: { description: "The connection is removed" },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
  },
})

/**
 * Org-admin routes of the Jira connector (ADR-083). The Jira app installs as
 * a Forge app, and its install event binds the site. The Atlassian account and
 * its OAuth app use the routes of `org-atlassian-oauth.ts`.
 */
export const jiraConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(setupRoute, async (c) => {
    const orgId = c.get("orgId")
    const user = c.get("user")
    if (!orgId || !user) return c.json({ error: "Unauthorized" }, 401)
    const { connectionId } = c.req.valid("query")
    const current = connectionId
      ? await getJiraConnection(orgId, connectionId)
      : undefined
    if (connectionId && !current)
      return c.json({ error: UNKNOWN_CONNECTION }, 404)
    if (
      (!current || current.status === "pending") &&
      (await hasPendingJiraSetupElsewhere({ userId: user.id, orgId }))
    )
      return c.json({ error: PENDING_ELSEWHERE }, 409)
    const connection = current
      ? await openJiraInstall({
          orgId,
          userId: user.id,
          connectionId: current.id,
        })
      : await openJiraSetup({ orgId, userId: user.id })
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json({ id: connection.id }, 200)
  })
  .openapi(cancelRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    return (await cancelJiraSetup(orgId, c.req.valid("query").connectionId))
      ? c.body(null, 204)
      : c.json(
          {
            error:
              "This Jira setup has progress. Finish it, or remove it on the Connectors page.",
          },
          409,
        )
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    const user = c.get("user")
    if (!orgId || !user) return c.json({ error: "Unauthorized" }, 401)
    const connection = await getJiraConnection(
      orgId,
      c.req.valid("query").connectionId,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        status: connection.status,
        isLinked: Boolean(await getAtlassianUserAccessToken(user.id)),
        siteHost: connection.siteHost ?? null,
        provisionStatus: connection.provisionStatus,
        provisionMessage: connection.provisionErrorCode
          ? userMessageForProvisionError(
              connection.provisionErrorCode as ForgeProvisionErrorCode,
              "jira",
            )
          : null,
      },
      200,
    )
  })
  .openapi(catalogRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connection = await getJiraConnection(
      orgId,
      c.req.valid("query").connectionId,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const access = jiraApiOf(connection, c.var.env, 10_000)
    if (!access)
      return c.json(
        {
          error:
            connection.status === "revoked"
              ? JIRA_RECONNECT_DETAIL
              : "The Jira app is not installed yet.",
        },
        400,
      )
    try {
      const [projects, customFields] = await Promise.all([
        listJiraProjects(access.api),
        listJiraCustomFields(access.api),
      ])
      return c.json({ projects, customFields }, 200)
    } catch (caught) {
      if (!(caught instanceof JiraUnauthorizedError)) throw caught
      await access.markRevoked()
      return c.json({ error: JIRA_RECONNECT_DETAIL }, 400)
    }
  })
  .openapi(provisionRoute, async (c) => {
    const orgId = c.get("orgId")
    const orgSlug = c.get("orgSlug")
    const user = c.get("user")
    if (!orgId || !orgSlug || !user)
      return c.json({ error: "Unauthorized" }, 401)
    const body = c.req.valid("json")
    const current = await getJiraConnection(orgId, body.connectionId)
    if (!current) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // The user takes the setup over, as in the setup route.
    if (
      current.status === "pending" &&
      (await hasPendingJiraSetupElsewhere({ userId: user.id, orgId }))
    )
      return c.json({ error: PENDING_ELSEWHERE }, 409)
    const connection = await patchJiraConnection(orgId, body.connectionId, {
      installedByUserId: user.id,
      installOpenedAt: new Date().toISOString(),
      siteHost: body.siteHost,
      forgeApiTokenEnc: encryptConnectionSecret(body.forgeApiToken, c.var.env),
      forgeOperatorEmail: body.forgeOperatorEmail,
      provisionStatus: "running",
      provisionErrorCode: null,
    })
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    await enqueueWorkflow(forgeProvision.spec, {
      orgId,
      orgSlug,
      connectionId: connection.id,
    })
    return c.body(null, 202)
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    return (await deleteJiraConnection(
      orgId,
      c.req.valid("query").connectionId,
    ))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })
