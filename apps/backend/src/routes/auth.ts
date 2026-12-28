import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider"
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client"
import { createAuthClient } from "better-auth/client"
import { and, eq, gt } from "drizzle-orm"
import type { Context, Hono } from "hono"

import type { AppEnv } from "../app/env.js"
import { atlassianLinkCallbackFirst } from "../auth/atlassian-link-callback.js"
import { getAuth } from "../auth/config.js"
import { checkInvitePage, earlyAccessKeys } from "../auth/early-access.js"
import {
  githubInstallationProofCallback,
  isGithubInstallationProofState,
} from "../auth/github-installation-proof.js"
import { githubOAuthUrls } from "../auth/github-oauth-urls.js"
import { MCP_SCOPES } from "../auth/mcp-scopes.js"
import {
  logOAuthError,
  prepareBetterAuthRequest,
} from "../auth/oauth-gateway-request.js"
import {
  parseOAuthConsentOrganizationIds,
  readOAuthRequestClientId,
  withOAuthRequestContext,
} from "../auth/oauth-organization.js"
import { applyMcpScopeRules } from "../auth/oauth-scope-request.js"
import { getSystemDb } from "../db/client.js"
import { invitations, organizations } from "../db/schema/auth.js"
import { billingSettings } from "../domain/billing.js"

function authorizationServersForProtectedResourceMetadata(
  env: AppEnv["Variables"]["env"],
  authServerMeta: Record<string, unknown>,
): string[] {
  if (env.AUTH_ISSUER) return [env.AUTH_ISSUER]
  const issuer = authServerMeta.issuer
  if (typeof issuer === "string" && issuer.length > 0) return [issuer]
  return [new URL("/.auth/api/v1/auth", env.AUTH_BASE_URL).href]
}

async function getMcpProtectedResourceMetadata(
  c: Context<AppEnv>,
  auth: ReturnType<typeof getAuth>,
  serverClient: ReturnType<typeof createAuthClient>,
): Promise<Record<string, unknown>> {
  const authServerRes = await oauthProviderAuthServerMetadata(auth)(c.req.raw)
  let authServerMeta: Record<string, unknown> = {}
  if (authServerRes.ok) {
    try {
      authServerMeta = (await authServerRes.json()) as Record<string, unknown>
    } catch {
      authServerMeta = {}
    }
  }

  const authorization_servers =
    authorizationServersForProtectedResourceMetadata(c.var.env, authServerMeta)

  const metadata = await serverClient.getProtectedResourceMetadata({
    resource: `${c.var.env.AUTH_BASE_URL}/mcp`,
    authorization_servers,
  })
  // Advertise only the MCP scopes. A client with no 401 scope challenge asks
  // for every advertised scope, so the list stays minimal (no OIDC scopes).
  return {
    ...(metadata as Record<string, unknown>),
    scopes_supported: [...MCP_SCOPES],
  }
}

export function registerAuthRoutes(app: Hono<AppEnv>) {
  const auth = getAuth()
  const serverClient = createAuthClient({
    plugins: [oauthProviderResourceClient()],
  })

  // Expose enabled social providers so the UI can render the correct sign in buttons
  // without hardcoding provider lists.
  app.get("/.auth/api/config", (c) => {
    const socialProviders = Object.entries(auth.options.socialProviders ?? {})
      .filter(([, value]) => value)
      .map(([provider]) => provider)

    return c.json({
      providers: socialProviders,
      // The UI sends a user only to this GitHub authorize page.
      githubAuthorizeUrl: githubOAuthUrls(c.var.env).authorizeUrl,
      // Only when this is true, the UI asks whether the organization has the
      // Billing link (ADR-083).
      billing: billingSettings(c.var.env) !== null,
    })
  })

  app.get("/.auth/api/v1/public/invitations/:invitationId", async (c) => {
    const invitationId = c.req.param("invitationId")
    const db = getSystemDb()
    const [invitation] = await db
      .select({
        email: invitations.email,
        organizationName: organizations.name,
        status: invitations.status,
        expiresAt: invitations.expiresAt,
      })
      .from(invitations)
      .innerJoin(
        organizations,
        eq(organizations.id, invitations.organizationId),
      )
      .where(
        and(
          eq(invitations.id, invitationId),
          eq(invitations.status, "pending"),
          gt(invitations.expiresAt, new Date()),
        ),
      )
      .limit(1)

    if (!invitation) {
      return c.json({ error: "Invitation not found or expired" }, 404)
    }
    return c.json(
      {
        email: invitation.email,
        organizationName: invitation.organizationName,
      },
      200,
    )
  })

  // The invite page (`/invite/<token>`, CTX-1989) checks its token here. A
  // usable token goes into an HttpOnly cookie that the sign-up reads.
  app.post("/.auth/api/v1/public/early-access-invite", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      token?: unknown
    } | null
    const token = typeof body?.token === "string" ? body.token : ""
    const { valid, setCookie } = await checkInvitePage(
      token,
      earlyAccessKeys(c.var.env),
      c.var.env.AUTH_BASE_URL.startsWith("https:"),
    )
    if (setCookie) c.header("set-cookie", setCookie)
    return c.json({ valid }, 200, { "cache-control": "no-store" })
  })

  // The Better Auth infra plugin reads `X-Request-Id` as its own
  // identification id and stores it in the `__infra-rid` cookie. Railway and
  // `backendOtelMiddleware` set that header on each request. With the cookie,
  // each server-side session lookup asks the infra KV for an unknown id, gets
  // 404, and retries for about 1.1 s. The request log keeps the id.
  // If the browser `sentinelClient` is added, this also removes its real id.
  app.use("/.auth/api/v1/auth/*", async (c, next) => {
    c.req.raw.headers.delete("x-request-id")
    await next()
  })

  app.on(["GET", "POST"], "/.auth/api/v1/auth/callback/atlassian", (c) =>
    atlassianLinkCallbackFirst(c),
  )

  // GitHub sends both the sign-in and the installation proof to the one
  // callback URL that the App lists. Only the proof state has this prefix.
  app.get("/.auth/api/v1/auth/callback/github", (c, next) =>
    isGithubInstallationProofState(c.req.query("state"))
      ? githubInstallationProofCallback(c)
      : next(),
  )

  app.on(["GET", "POST"], "/.auth/api/v1/auth/*", async (c) => {
    const prepared = await prepareBetterAuthRequest(c.req.raw, c.var.env)
    prepared.request = await applyMcpScopeRules(prepared.request)
    const isOAuthConsent = c.req.path.endsWith("/oauth2/consent")
    const submittedOrganizationIds = parseOAuthConsentOrganizationIds(
      c.req.header("x-ctxpipe-oauth-organization"),
    )
    const clientId = await readOAuthRequestClientId(prepared.request)
    const response = await withOAuthRequestContext(
      {
        submittedOrganizationIds: isOAuthConsent
          ? submittedOrganizationIds
          : undefined,
        clientId,
      },
      () => auth.handler(prepared.request),
    )
    if (response.status >= 400) {
      await logOAuthError(prepared.request, response, prepared.oauthTokenHints)
    }
    return response
  })

  app.get("/.well-known/openai-apps-challenge", (c) => {
    c.header("Cache-Control", "no-store")
    const token = c.var.env.OPENAI_APPS_CHALLENGE?.trim()
    return token ? c.text(token) : c.notFound()
  })

  app.get("/.well-known/oauth-authorization-server", (c) =>
    oauthProviderAuthServerMetadata(auth)(c.req.raw),
  )

  app.get("/.well-known/openid-configuration", (c) =>
    oauthProviderOpenIdConfigMetadata(auth)(c.req.raw),
  )

  // RFC 8414 path-inserted discovery when clients treat the issuer as …/mcp
  app.get("/.well-known/oauth-authorization-server/mcp", (c) =>
    oauthProviderAuthServerMetadata(auth)(c.req.raw),
  )

  app.get("/.well-known/openid-configuration/mcp", (c) =>
    oauthProviderOpenIdConfigMetadata(auth)(c.req.raw),
  )

  // RFC 8414 path-inserted discovery for issuer https://<host>/.auth/api/v1/auth
  app.get("/.well-known/oauth-authorization-server/.auth/api/v1/auth", (c) =>
    oauthProviderAuthServerMetadata(auth)(c.req.raw),
  )

  app.get("/.well-known/openid-configuration/.auth/api/v1/auth", (c) =>
    oauthProviderOpenIdConfigMetadata(auth)(c.req.raw),
  )

  app.get("/mcp/.well-known/openid-configuration", (c) =>
    oauthProviderOpenIdConfigMetadata(auth)(c.req.raw),
  )

  const serveMcpProtectedResourceMetadata = async (c: Context<AppEnv>) => {
    const metadata = await getMcpProtectedResourceMetadata(
      c,
      auth,
      serverClient,
    )
    return c.json(metadata, 200, {
      "Cache-Control":
        "public, max-age=15, stale-while-revalidate=15, stale-if-error=86400",
    })
  }

  // RFC 9728 default path; some MCP clients probe here before path-specific metadata.
  app.get(
    "/.well-known/oauth-protected-resource",
    serveMcpProtectedResourceMetadata,
  )

  app.get(
    "/.well-known/oauth-protected-resource/mcp",
    serveMcpProtectedResourceMetadata,
  )
  return app
}
