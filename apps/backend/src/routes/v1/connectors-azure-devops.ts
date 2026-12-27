import { createRoute, z } from "@hono/zod-openapi"

import { azureDevOpsOrganizationSchema } from "../../domain/workspace-sources/providers/azure-devops.js"
import { getMicrosoftConnection } from "../../models/microsoft-connector.js"
import {
  AzureDevOpsApiError,
  azureDevOpsApi,
  azureDevOpsProvider,
  listAzureDevOpsOrganizations,
  listAzureDevOpsProjects,
} from "../../services/azure-devops/client.js"
import { MicrosoftRevokedError } from "../../services/microsoft-entra/oauth.js"
import {
  microsoftConnectorRoutes,
  microsoftOauthCallbackRoutes,
} from "./connectors-microsoft.js"

const error = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Azure DevOps connection"

const organizationsRoute = createRoute({
  method: "get",
  path: "/organizations",
  request: { query: z.object({ connectionId: z.string().min(1) }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ organizations: z.array(z.string()) }),
        },
      },
      description: "The Azure DevOps organizations of the connected account",
    },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("Azure DevOps does not answer"),
  },
})

const projectsRoute = createRoute({
  method: "get",
  path: "/projects",
  request: {
    query: z.object({
      connectionId: z.string().min(1),
      organization: azureDevOpsOrganizationSchema,
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            projects: z.array(z.object({ id: z.string(), name: z.string() })),
          }),
        },
      },
      description: "The projects of an organization",
    },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("Azure DevOps does not answer"),
  },
})

/** What a person can do about an error of a list. */
function listProblem(
  caught: unknown,
  noAccess: string,
): { error: string; status: 400 | 502 } {
  if (caught instanceof MicrosoftRevokedError)
    return {
      error:
        "Microsoft does not accept the access of this connection. Reconnect Azure DevOps.",
      status: 400,
    }
  if (!(caught instanceof AzureDevOpsApiError)) throw caught
  return caught.isNoAccess
    ? { error: noAccess, status: 400 }
    : {
        error: caught.isRateLimit
          ? "Azure DevOps limits the requests of this account now. Try again in a few minutes."
          : "Azure DevOps does not answer now. Try again in a few minutes.",
        status: 502,
      }
}

/**
 * Org-admin routes of the Azure DevOps connector (ADR-089). The connection
 * holds the access of one Microsoft account. Each Workspace selects its
 * projects. No route gives a token of Microsoft.
 */
export const azureDevOpsConnectorRoutes = microsoftConnectorRoutes(
  azureDevOpsProvider,
)
  .openapi(organizationsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const connection = await getMicrosoftConnection(
      {
        type: "azure-devops",
        orgId,
        connectionId: c.req.valid("query").connectionId,
      },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const organizations = await listAzureDevOpsOrganizations(
        azureDevOpsApi(connection, env, { isInteractive: true }),
      )
      return c.json({ organizations }, 200)
    } catch (caught) {
      const { error, status } = listProblem(
        caught,
        "This Microsoft account has no Azure DevOps profile. Sign in to Azure DevOps with it one time, then try again.",
      )
      return c.json({ error }, status)
    }
  })
  .openapi(projectsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId, organization } = c.req.valid("query")
    const connection = await getMicrosoftConnection(
      { type: "azure-devops", orgId, connectionId },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const projects = await listAzureDevOpsProjects(
        azureDevOpsApi(connection, env, { isInteractive: true }),
        organization,
      )
      return c.json({ projects }, 200)
    } catch (caught) {
      const { error, status } = listProblem(
        caught,
        `The connected account cannot open the organization ${organization}. Ask an administrator of the organization to add the account, or connect an account of its Microsoft Entra tenant.`,
      )
      return c.json({ error }, status)
    }
  })

export const azureDevOpsOauthCallbackRoutes =
  microsoftOauthCallbackRoutes(azureDevOpsProvider)
