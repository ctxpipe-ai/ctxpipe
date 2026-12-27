import { createRoute, z } from "@hono/zod-openapi"

import {
  sharePointDriveIdSchema,
  sharePointSiteIdSchema,
} from "../../domain/workspace-sources/providers/sharepoint.js"
import { getMicrosoftConnection } from "../../models/microsoft-connector.js"
import { withoutEmailAddresses } from "../../services/connectors/customer-text.js"
import {
  MicrosoftRevokedError,
  microsoftApp,
} from "../../services/microsoft-entra/oauth.js"
import { MicrosoftGraphError } from "../../services/microsoft-graph/request.js"
import {
  getSharePointSite,
  listSharePointFolders,
  listSharePointLibraries,
  parseSharePointSiteUrl,
  sharePointGraph,
  sharePointProvider,
} from "../../services/sharepoint/client.js"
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
const UNKNOWN_CONNECTION = "Unknown SharePoint connection"

const named = z.object({ id: z.string(), name: z.string() })
/** The editor writes the names into the source file, which is in Git. */
const publicName = ({ id, name }: { id: string; name: string }) => ({
  id,
  name: withoutEmailAddresses(name),
})

const siteRoute = createRoute({
  method: "get",
  path: "/site",
  request: {
    query: z.object({
      connectionId: z.string().min(1),
      /**
       * The address of the site, as a person copies it from the browser, or
       * the site id of a source.
       */
      site: z.string().min(1).max(2_000),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            /** Null when nobody granted the site, or the person cannot open it. */
            site: named.extend({ libraries: z.array(named) }).nullable(),
            /** The app that a SharePoint administrator grants the site to. */
            applicationId: z.string(),
          }),
        },
      },
      description: "The site with its document libraries",
    },
    400: error("The address or the connection is not good"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("SharePoint does not answer"),
  },
})

const foldersRoute = createRoute({
  method: "get",
  path: "/folders",
  request: {
    query: z.object({
      connectionId: z.string().min(1),
      libraryId: sharePointDriveIdSchema,
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ folders: z.array(named) }) },
      },
      description: "The folders at the top of a document library",
    },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("SharePoint does not answer"),
  },
})

/** What a person can do about an error of a read. */
function readProblem(caught: unknown): { error: string; status: 400 | 502 } {
  if (caught instanceof MicrosoftRevokedError)
    return {
      error:
        "Microsoft does not accept the access of this connection. Reconnect SharePoint.",
      status: 400,
    }
  if (!(caught instanceof MicrosoftGraphError)) throw caught
  return caught.isNoAccess
    ? {
        error:
          "The connected account cannot open the document libraries. Give it access in SharePoint.",
        status: 400,
      }
    : {
        error: caught.isRateLimit
          ? "SharePoint limits the requests of this account now. Try again in a few minutes."
          : "SharePoint does not answer now. Try again in a few minutes.",
        status: 502,
      }
}

/**
 * Org-admin routes of the SharePoint connector (ADR-090). The connection holds
 * the access of one Microsoft account, and Microsoft gives only the sites that
 * an administrator granted to the app. No route gives a token of Microsoft.
 */
export const sharePointConnectorRoutes = microsoftConnectorRoutes(
  sharePointProvider,
)
  .openapi(siteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId, site: wanted } = c.req.valid("query")
    const address =
      sharePointSiteIdSchema.safeParse(wanted).data ??
      parseSharePointSiteUrl(wanted)
    if (!address)
      return c.json(
        {
          error:
            "Paste the address of a SharePoint site, for example https://acme.sharepoint.com/sites/handbook. ctxpipe does not read personal OneDrive folders.",
        },
        400,
      )
    const connection = await getMicrosoftConnection(
      { type: "sharepoint", orgId, connectionId },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const applicationId = microsoftApp(env)?.clientId ?? ""
    try {
      const graph = sharePointGraph(connection, env, { isInteractive: true })
      const site = await getSharePointSite(graph, address)
      if (!site) return c.json({ applicationId, site: null }, 200)
      const libraries = await listSharePointLibraries(graph, site.id)
      return c.json(
        {
          applicationId,
          site: {
            ...publicName({
              id: site.id,
              name: site.displayName?.trim() || new URL(site.webUrl).pathname,
            }),
            libraries: libraries.map(publicName),
          },
        },
        200,
      )
    } catch (caught) {
      const { error, status } = readProblem(caught)
      return c.json({ error }, status)
    }
  })
  .openapi(foldersRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId, libraryId } = c.req.valid("query")
    const connection = await getMicrosoftConnection(
      { type: "sharepoint", orgId, connectionId },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const folders = await listSharePointFolders(
        sharePointGraph(connection, env, { isInteractive: true }),
        libraryId,
      )
      return c.json({ folders: folders.map(publicName) }, 200)
    } catch (caught) {
      const { error, status } = readProblem(caught)
      return c.json({ error }, status)
    }
  })

export const sharePointOauthCallbackRoutes =
  microsoftOauthCallbackRoutes(sharePointProvider)
