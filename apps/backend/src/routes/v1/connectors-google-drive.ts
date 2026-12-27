import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { hasOrgAdminOrOwnerRole } from "../../auth/withAuth.js"
import {
  GOOGLE_DRIVE_SOURCE_MAX_FILES,
  googleDriveFileIdSchema,
} from "../../domain/workspace-sources/providers/google-drive.js"
import { resumeConnectionSources } from "../../domain/workspace-sources/recheck-access.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  addGoogleDrivePickedFiles,
  deleteGoogleDriveConnection,
  getGoogleDriveConnection,
  saveGoogleDriveConnection,
} from "../../models/google-drive-connector.js"
import { getLogger } from "../../observability/logger.js"
import { pkcePair } from "../../services/connectors/oauth/pkce.js"
import { oauthRelayResponse } from "../../services/connectors/oauth/relay.js"
import { withGoogleDriveToken } from "../../services/google-drive/access.js"
import {
  GoogleDriveApiError,
  getGoogleDriveAccount,
  getGoogleDriveFile,
} from "../../services/google-drive/client.js"
import { withoutEmailAddresses } from "../../services/google-drive/converter.js"
import {
  exchangeGoogleDriveCode,
  GoogleDriveMissingAccessError,
  GoogleDriveRevokedError,
  googleDriveApp,
  googleDriveAuthorizeUrl,
  googleDriveOAuthState,
  googleDrivePkceCookie,
  googleDrivePkceVerifier,
} from "../../services/google-drive/oauth.js"

const ErrorResponseSchema = z.object({ error: z.string() })
const ConnectionIdQuerySchema = z.object({ connectionId: z.string().min(1) })
const error = (description: string) => ({
  content: { "application/json": { schema: ErrorResponseSchema } },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Google Drive connection"
const NOT_CONFIGURED =
  "Google Drive is not set up on this ctxpipe deployment. Ask the operator to add the Google Drive settings."
const RECONNECT_MESSAGE =
  "Google does not accept the access of this connection. Reconnect Google Drive."
const NOT_THE_OWNER =
  "Only the person who connected this Google account can pick files from it."

const setupRoute = createRoute({
  method: "get",
  path: "/setup",
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ isConfigured: z.boolean() }) },
      },
      description: "Whether this deployment has the Google Drive settings",
    },
  },
})

const oauthStartRoute = createRoute({
  method: "get",
  path: "/oauth/start",
  request: {
    query: z.object({
      /** Set to reconnect this connection. */
      connectionId: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({ authorizationUrl: z.string().url() }),
        },
      },
      description: "The Google page that asks for the access",
    },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    503: error(NOT_CONFIGURED),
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
            accountName: z.string(),
          }),
        },
      },
      description: "The Google Drive connection, without secrets",
    },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
  },
})

const PickedFilesSchema = z.object({
  /** True for the person who connected the account. */
  canPick: z.boolean(),
  files: z.array(
    z.object({ id: z.string(), name: z.string(), mimeType: z.string() }),
  ),
})

const listFilesRoute = createRoute({
  method: "get",
  path: "/files",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: PickedFilesSchema } },
      description: "The files that were picked for this connection",
    },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
  },
})

const pickerTokenRoute = createRoute({
  method: "post",
  path: "/picker-token",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            accessToken: z.string(),
            apiKey: z.string(),
            projectNumber: z.string(),
          }),
        },
      },
      description:
        "What the Google Picker needs. The token ends within one hour.",
    },
    400: error(RECONNECT_MESSAGE),
    401: error("Unauthorized"),
    403: error(NOT_THE_OWNER),
    404: error(UNKNOWN_CONNECTION),
    503: error(NOT_CONFIGURED),
  },
})

const addFilesRoute = createRoute({
  method: "post",
  path: "/files",
  request: {
    query: ConnectionIdQuerySchema,
    body: {
      content: {
        "application/json": {
          schema: z.object({
            fileIds: z
              .array(googleDriveFileIdSchema)
              .min(1)
              .max(GOOGLE_DRIVE_SOURCE_MAX_FILES),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PickedFilesSchema.extend({
            /** The picked files that ctxpipe cannot read, with the reason. */
            refused: z.array(z.string()),
          }),
        },
      },
      description: "The picked files are added to the connection",
    },
    400: error(RECONNECT_MESSAGE),
    401: error("Unauthorized"),
    403: error(NOT_THE_OWNER),
    404: error(UNKNOWN_CONNECTION),
    409: error("The connection has too many files"),
  },
})

const deleteRoute = createRoute({
  method: "delete",
  path: "/",
  request: { query: ConnectionIdQuerySchema },
  responses: {
    204: { description: "The connection and its tokens are deleted" },
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
  },
})

/**
 * Org-admin routes of the Google Drive connector (ADR-086). The connection
 * holds the access to one Google account, and the list of the files that its
 * owner picked. Each Workspace selects its files from that list.
 */
export const googleDriveConnectorRoutes = new OpenAPIHono<AppEnv>()
  .openapi(setupRoute, (c) =>
    c.json({ isConfigured: googleDriveApp(c.var.env) !== null }, 200),
  )
  .openapi(oauthStartRoute, async (c) => {
    const user = c.get("user")
    const orgId = c.get("orgId")
    const orgSlug = c.get("orgSlug") ?? c.req.param("orgSlug")
    if (!user || !orgId || !orgSlug)
      return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const app = googleDriveApp(env)
    if (!app) return c.json({ error: NOT_CONFIGURED }, 503)
    const { connectionId } = c.req.valid("query")
    if (
      connectionId &&
      !(await getGoogleDriveConnection(orgId, connectionId, env))
    )
      return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const { codeVerifier, codeChallenge } = pkcePair()
    const { state, nonce } = googleDriveOAuthState.create({
      authSecret: env.AUTH_SECRET,
      orgId,
      orgSlug,
      userId: user.id,
      connectionId,
    })
    c.header(
      "Set-Cookie",
      googleDrivePkceCookie(env).set({ nonce, codeVerifier }),
    )
    return c.json(
      {
        authorizationUrl: googleDriveAuthorizeUrl({
          env,
          app,
          state,
          codeChallenge,
        }),
      },
      200,
    )
  })
  .openapi(statusRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connection = await getGoogleDriveConnection(
      orgId,
      c.req.valid("query").connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      { status: connection.status, accountName: connection.accountName },
      200,
    )
  })
  .openapi(listFilesRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const connection = await getGoogleDriveConnection(
      orgId,
      c.req.valid("query").connectionId,
      c.var.env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    return c.json(
      {
        canPick: connection.ownerUserId === c.get("user")?.id,
        files: connection.pickedFiles,
      },
      200,
    )
  })
  .openapi(pickerTokenRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const app = googleDriveApp(env)
    if (!app) return c.json({ error: NOT_CONFIGURED }, 503)
    const connection = await getGoogleDriveConnection(
      orgId,
      c.req.valid("query").connectionId,
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    // The Picker shows the Drive of the owner, and the token reads each file
    // that the owner picked, also for another organization.
    if (connection.ownerUserId !== c.get("user")?.id)
      return c.json({ error: NOT_THE_OWNER }, 403)
    try {
      // A call to Google first, so that a revoked access shows here and not
      // as an empty Picker.
      const accessToken = await withGoogleDriveToken(
        connection,
        env,
        async (token) => {
          await getGoogleDriveAccount(token)
          return token
        },
      )
      c.header("Cache-Control", "no-store")
      return c.json(
        {
          accessToken,
          apiKey: app.pickerApiKey,
          projectNumber: app.projectNumber,
        },
        200,
      )
    } catch (caught) {
      if (caught instanceof GoogleDriveRevokedError)
        return c.json({ error: RECONNECT_MESSAGE }, 400)
      throw caught
    }
  })
  .openapi(addFilesRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId } = c.req.valid("query")
    const connection = await getGoogleDriveConnection(orgId, connectionId, env)
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    if (connection.ownerUserId !== c.get("user")?.id)
      return c.json({ error: NOT_THE_OWNER }, 403)
    try {
      const read = await mapWithConcurrency(
        [...new Set(c.req.valid("json").fileIds)],
        5,
        (id) =>
          withGoogleDriveToken(connection, env, (token) =>
            getGoogleDriveFile(token, id, { interactive: true }),
          ),
      )
      const files = await addGoogleDrivePickedFiles({
        orgId,
        connectionId,
        files: read.flatMap((file) =>
          "missing" in file
            ? []
            : [
                {
                  id: file.id,
                  name: withoutEmailAddresses(file.name),
                  mimeType: file.mimeType,
                },
              ],
        ),
      })
      if (!files)
        return c.json(
          {
            error:
              "This connection has too many picked files. Remove the connection and connect again to start a new list.",
          },
          409,
        )
      // A file that was out of access can be readable again.
      await resumeConnectionSources({
        orgId,
        connectionId,
        provider: "google-drive",
        env,
      })
      return c.json(
        {
          canPick: true,
          files,
          refused: read.flatMap((file) =>
            "missing" in file ? [file.missing] : [],
          ),
        },
        200,
      )
    } catch (caught) {
      if (caught instanceof GoogleDriveRevokedError)
        return c.json({ error: RECONNECT_MESSAGE }, 400)
      throw caught
    }
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    // No revoke at Google: it would also end the connections of the same
    // person in other organizations.
    return (await deleteGoogleDriveConnection(
      orgId,
      c.req.valid("query").connectionId,
    ))
      ? c.body(null, 204)
      : c.json({ error: UNKNOWN_CONNECTION }, 404)
  })

const oauthCallbackRoute = createRoute({
  method: "get",
  path: "/callback",
  request: {
    query: z.object({
      code: z.string().optional(),
      error: z.string().optional(),
      state: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: { "text/html": { schema: z.string() } },
      description: "The page that ends the popup",
    },
    400: error("The flow is not valid, or another browser started it"),
    401: error("Unauthorized"),
  },
})

export const googleDriveOauthCallbackRoutes = new OpenAPIHono<AppEnv>().openapi(
  oauthCallbackRoute,
  async (c) => {
    const user = c.get("user")
    if (!user || !c.get("session"))
      return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const query = c.req.valid("query")
    const state = googleDriveOAuthState.verify({
      authSecret: env.AUTH_SECRET,
      state: query.state ?? "",
    })
    const codeVerifier =
      state && googleDrivePkceVerifier(c.req.header("cookie"), state.nonce)
    if (!state || state.userId !== user.id || !codeVerifier)
      return c.json({ error: "Invalid Google Drive OAuth state" }, 400)
    const { orgId, connectionId } = state
    const relay = (result: { connectionId: string } | { error: string }) =>
      oauthRelayResponse({
        provider: "google-drive",
        label: "Google Drive",
        baseUrl: env.AUTH_BASE_URL,
        orgSlug: state.orgSlug,
        result,
        setCookie: googleDrivePkceCookie(env).clear(),
      })
    if (query.error || !query.code)
      return relay({
        error:
          query.error === "access_denied"
            ? "You did not give ctxpipe access to Google Drive. Connect again to continue."
            : "Google did not complete the sign-in. Connect again.",
      })
    if (!(await hasOrgAdminOrOwnerRole({ headers: c.req.raw.headers, orgId })))
      return relay({
        error:
          "You no longer have permission to connect Google Drive to this organization",
      })
    try {
      const app = googleDriveApp(env)
      if (!app) return relay({ error: NOT_CONFIGURED })
      const tokens = await exchangeGoogleDriveCode({
        env,
        app,
        code: query.code,
        codeVerifier,
      })
      const account = await getGoogleDriveAccount(tokens.accessToken)
      const saved = await saveGoogleDriveConnection({
        orgId,
        env,
        connectionId,
        ownerUserId: user.id,
        account: {
          id: account.id,
          name: withoutEmailAddresses(account.name ?? "") || "Google account",
        },
        tokens,
      })
      if (!saved.ok)
        return relay({
          error:
            saved.reason === "removed"
              ? "The Google Drive connection was removed. Add a new connection."
              : "This connection is for another Google account. Sign in with that account, or add a new connection.",
        })
      if (!saved.isNew)
        await resumeConnectionSources({
          orgId,
          connectionId: saved.connectionId,
          provider: "google-drive",
          env,
        })
      return relay({ connectionId: saved.connectionId })
    } catch (caught) {
      getLogger().error(
        caught instanceof Error ? caught : new Error("Unknown error"),
        { step: "google_drive.oauth_callback" },
      )
      return relay({
        error:
          caught instanceof GoogleDriveMissingAccessError
            ? caught.message
            : caught instanceof GoogleDriveApiError
              ? `${caught.message}. Ask the operator to check that the Google Drive API is on in the Google Cloud project.`
              : "Google Drive could not be connected. Close this window and try again.",
      })
    }
  },
)
