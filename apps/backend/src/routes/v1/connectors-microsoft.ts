import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi"

import type { AppEnv } from "../../app/env.js"
import { hasOrgAdminOrOwnerRole } from "../../auth/withAuth.js"
import { resumeConnectionSources } from "../../domain/workspace-sources/recheck-access.js"
import {
  deleteMicrosoftConnection,
  getMicrosoftConnectionConfig,
  saveMicrosoftConnection,
} from "../../models/microsoft-connector.js"
import { getLogger } from "../../observability/logger.js"
import { withoutEmailAddresses } from "../../services/connectors/customer-text.js"
import { pkcePair } from "../../services/connectors/oauth/pkce.js"
import {
  oauthInvalidStateResponse,
  oauthRelayResponse,
} from "../../services/connectors/oauth/relay.js"
import {
  exchangeMicrosoftCode,
  MicrosoftMissingAccessError,
  type MicrosoftProvider,
  microsoftAppOf,
  microsoftAuthorizeUrl,
  microsoftOAuthState,
  microsoftPkceCookie,
  microsoftPkceVerifier,
} from "../../services/microsoft-entra/oauth.js"

const error = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const notConfigured = (label: string) =>
  `${label} is not set up on this ctxpipe deployment. Ask the operator to add the Microsoft Entra settings.`

const setupRoute = createRoute({
  method: "get",
  path: "/setup",
  responses: {
    200: {
      content: {
        "application/json": { schema: z.object({ isConfigured: z.boolean() }) },
      },
      description: "Whether this deployment has the Microsoft Entra settings",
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
      description: "The Microsoft page that asks for the access",
    },
    401: error("Unauthorized"),
    404: error("Unknown connection"),
    503: error("The deployment has no Microsoft Entra settings"),
  },
})

const deleteRoute = createRoute({
  method: "delete",
  path: "/",
  request: { query: z.object({ connectionId: z.string().min(1) }) },
  responses: {
    204: { description: "The connection and its tokens are deleted" },
    401: error("Unauthorized"),
    404: error("Unknown connection"),
  },
})

/**
 * The org-admin routes that each connector with the Microsoft sign-in has
 * (ADR-089): the settings check, the start of the sign-in, and the removal.
 */
export const microsoftConnectorRoutes = (provider: MicrosoftProvider) =>
  new OpenAPIHono<AppEnv>()
    .openapi(setupRoute, (c) =>
      c.json(
        { isConfigured: microsoftAppOf(provider, c.var.env) !== null },
        200,
      ),
    )
    .openapi(oauthStartRoute, async (c) => {
      const user = c.get("user")
      const orgId = c.get("orgId")
      const orgSlug = c.get("orgSlug") ?? c.req.param("orgSlug")
      if (!user || !orgId || !orgSlug)
        return c.json({ error: "Unauthorized" }, 401)
      const env = c.var.env
      const app = microsoftAppOf(provider, env)
      if (!app) return c.json({ error: notConfigured(provider.label) }, 503)
      const { connectionId } = c.req.valid("query")
      const connection =
        connectionId &&
        (await getMicrosoftConnectionConfig({
          type: provider.type,
          orgId,
          connectionId,
        }))
      if (connectionId && !connection)
        return c.json({ error: `Unknown ${provider.label} connection` }, 404)
      const { codeVerifier, codeChallenge } = pkcePair()
      const { state, nonce } = microsoftOAuthState(provider).create({
        authSecret: env.AUTH_SECRET,
        orgId,
        orgSlug,
        userId: user.id,
        connectionId,
      })
      c.header(
        "Set-Cookie",
        microsoftPkceCookie(provider, env).set({ nonce, codeVerifier }),
      )
      return c.json(
        {
          authorizationUrl: microsoftAuthorizeUrl({
            provider,
            env,
            app,
            state,
            codeChallenge,
          }),
        },
        200,
      )
    })
    .openapi(deleteRoute, async (c) => {
      const orgId = c.get("orgId")
      if (!orgId) return c.json({ error: "Unauthorized" }, 401)
      // Microsoft has no request that ends only the access of this app for
      // one person, so the access ends in the settings of the account.
      return (await deleteMicrosoftConnection({
        type: provider.type,
        orgId,
        connectionId: c.req.valid("query").connectionId,
      }))
        ? c.body(null, 204)
        : c.json({ error: `Unknown ${provider.label} connection` }, 404)
    })

const oauthCallbackRoute = createRoute({
  method: "get",
  path: "/callback",
  request: {
    query: z.object({
      code: z.string().optional(),
      error: z.string().optional(),
      error_description: z.string().optional(),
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

/** The text for a sign-in that Microsoft ended with an error. */
function refusalText(
  label: string,
  code: string | undefined,
  description: string | undefined,
): string {
  // 90094 and 90095: only an admin of the tenant can give this access.
  if (/^AADSTS9009[45]\b/.test(description ?? ""))
    return `Your company lets only an admin approve ctxpipe. Ask a Microsoft Entra admin to approve it, then connect again.`
  return code === "access_denied"
    ? `You did not give ctxpipe access to ${label}. Connect again to continue. If Microsoft asked for an admin approval, ask a Microsoft Entra admin to approve ctxpipe first.`
    : "Microsoft did not complete the sign-in. Connect again."
}

export const microsoftOauthCallbackRoutes = (provider: MicrosoftProvider) =>
  new OpenAPIHono<AppEnv>().openapi(oauthCallbackRoute, async (c) => {
    const user = c.get("user")
    if (!user || !c.get("session"))
      return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { type, label } = provider
    const query = c.req.valid("query")
    const state = microsoftOAuthState(provider).verify({
      authSecret: env.AUTH_SECRET,
      state: query.state ?? "",
    })
    const codeVerifier =
      state &&
      microsoftPkceVerifier(provider, c.req.header("cookie"), state.nonce)
    if (!state || state.userId !== user.id || !codeVerifier)
      return oauthInvalidStateResponse(label)
    const { orgId } = state
    const relay = (result: { connectionId: string } | { error: string }) =>
      oauthRelayResponse({
        provider: type,
        label,
        baseUrl: env.AUTH_BASE_URL,
        orgSlug: state.orgSlug,
        result,
        setCookie: microsoftPkceCookie(provider, env).clear(),
      })
    if (query.error || !query.code)
      return relay({
        error: refusalText(label, query.error, query.error_description),
      })
    if (!(await hasOrgAdminOrOwnerRole({ headers: c.req.raw.headers, orgId })))
      return relay({
        error: `You no longer have permission to connect ${label} to this organization`,
      })
    try {
      const app = microsoftAppOf(provider, env)
      if (!app) return relay({ error: notConfigured(label) })
      const { account, tokens } = await exchangeMicrosoftCode({
        provider,
        env,
        app,
        code: query.code,
        codeVerifier,
      })
      const saved = await saveMicrosoftConnection({
        type,
        orgId,
        env,
        connectionId: state.connectionId,
        account: {
          ...account,
          name:
            withoutEmailAddresses(account.name ?? "") || "Microsoft account",
        },
        tokens,
      })
      if (!saved.ok)
        return relay({
          error:
            saved.reason === "removed"
              ? `The ${label} connection was removed. Add a new connection.`
              : "This connection is for another company (Microsoft Entra tenant). Sign in with an account of that company, or add a new connection.",
        })
      if (!saved.isNew)
        await resumeConnectionSources({
          orgId,
          connectionId: saved.connectionId,
          provider: type,
          env,
        })
      return relay({ connectionId: saved.connectionId })
    } catch (caught) {
      getLogger().error(
        caught instanceof Error ? caught : new Error("Unknown error"),
        { step: "microsoft.oauth_callback", provider: type },
      )
      return relay({
        error:
          caught instanceof MicrosoftMissingAccessError
            ? `${caught.message} Ask the operator of ctxpipe to check the permissions of the Microsoft Entra app, then connect again.`
            : `${label} could not be connected. Close this window and try again.`,
      })
    }
  })
