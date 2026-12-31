import { apiKey } from "@better-auth/api-key"
import { dash } from "@better-auth/infra"
import { oauthProvider } from "@better-auth/oauth-provider"
import { passkey } from "@better-auth/passkey"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError, createAuthMiddleware, getOAuthState } from "better-auth/api"
import {
  bearer,
  deviceAuthorization,
  jwt,
  organization,
  twoFactor,
} from "better-auth/plugins"
import { createAccessControl } from "better-auth/plugins/access"
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from "better-auth/plugins/organization/access"
import { eq } from "drizzle-orm"

import { isPreviewDeployment } from "../../../../shared/deployment-environment.js"
import { parseEnv } from "../config/env.js"
import { type Db, initDb } from "../db/client.js"
import { schema } from "../db/schema.js"
import { members, users } from "../db/schema/auth.js"
import { crmIntakeRecords, recordSignupForCrm } from "../domain/crm-intake.js"
import { isValidSlug } from "../domain/workspaces/slug.js"
import { emailTransport } from "../email/configured.js"
import { generateObjectId } from "../lib/id.js"
import { log } from "../observability/logger.js"
import { apiKeyLifecycleEvents } from "./api-key-events.js"
import { limitApiKeyHeader } from "./api-key-rate-limit.js"
import { auditEventHooks, noteCreatedSession } from "./audit-events.js"
import {
  endSessionOfBannedUser,
  refuseBannedOAuthSubjects,
  refuseSessionOfBannedUser,
} from "./ban.js"
import {
  earlyAccessKeys,
  earlyAccessUserCreateBefore,
  guardEmailSignUp,
  keepGoogleHostedDomain,
  guardOrganizationCreate,
} from "./early-access.js"
import { githubOAuthUrls } from "./github-oauth-urls.js"
import {
  countAtSend,
  countInvitationEmail,
  countResentInvitation,
  refuseOverLimit,
} from "./invitation-email-limit.js"
import { invitationEmailLink } from "./invitation-email-url.js"
import { recordExtendedSessionPlace, recordLastSignIn } from "./last-sign-in.js"
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "./mcp-scopes.js"
import { assertNameLength, newUserName } from "./name-limit.js"
import { resolveOAuthGrantReference } from "./oauth-grants.js"
import {
  getOAuthConsentOrganizationIds,
  getOAuthRequestClientId,
  oauthAccessTokenClaims,
  resolveOAuthConsentOrganizationIds,
  selectOAuthOrganizationBinding,
} from "./oauth-organization.js"
import {
  finishNewApiKey,
  guardApiKeySession,
} from "./personal-api-key-organizations.js"
import {
  clearUnverifiedSessionCookie,
  jwksForCurrentSecret,
} from "./secret-rotation.js"

function assertOrganizationSlug(slug: string | undefined): void {
  if (slug === undefined || isValidSlug(slug)) return
  throw new APIError("BAD_REQUEST", {
    message:
      "The organization slug may contain only lowercase letters, numbers, and single hyphens between them, at most 64 characters.",
  })
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>
export type AuthUser = BetterAuthInstance["$Infer"]["Session"]["user"]
export type AuthSession = BetterAuthInstance["$Infer"]["Session"]["session"]

const AUTH_MODEL_ID_PREFIX: Record<string, string> = {
  account: "acct",
  apikey: "key",
  member: "mbr",
  organization: "org",
  passkey: "pass",
  session: "sess",
  twoFactor: "tfa",
  user: "user",
  verification: "ver",
}

function toTypeSlug(model: string): string {
  const knownPrefix = AUTH_MODEL_ID_PREFIX[model]
  if (knownPrefix) return knownPrefix
  const slug = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
  return slug.length > 0 ? slug : "id"
}

/** The `client_id` of the ctxpipe CLI's device login (packages/cli, `AUTH_CLIENT_ID`). */
export const DEVICE_LOGIN_CLIENT_ID = "ctxpipe-cli"

const API_KEY_ACTIONS = ["create", "read", "update", "delete"] as const

const apiKeyExpiration = {
  defaultExpiresIn: 1000 * 60 * 60 * 24 * 30,
  disableCustomExpiresTime: false,
} as const

/**
 * Off: this limiter moves its window on each request, so a busy key gets its
 * limit in total and not per hour (CTX-1760). The before hook below limits
 * each key with `api-key-rate-limit.ts`.
 */
const apiKeyRateLimit = { enabled: false } as const

/** User (`default`) + org-owned configs passed to `apiKey()`. Keep `default` for existing rows. */
const apiKeyPluginConfigurations = [
  {
    configId: "default",
    references: "user" as const,
    enableSessionForAPIKeys: true,
    keyExpiration: apiKeyExpiration,
    rateLimit: apiKeyRateLimit,
  },
  {
    configId: "organization",
    references: "organization" as const,
    enableSessionForAPIKeys: false,
    keyExpiration: apiKeyExpiration,
    rateLimit: apiKeyRateLimit,
  },
]

const organizationAccessControl = createAccessControl({
  ...defaultStatements,
  apiKey: API_KEY_ACTIONS,
})

const organizationRoles = {
  owner: organizationAccessControl.newRole({
    ...ownerAc.statements,
    apiKey: API_KEY_ACTIONS,
  }),
  admin: organizationAccessControl.newRole({
    ...adminAc.statements,
    apiKey: API_KEY_ACTIONS,
  }),
  member: organizationAccessControl.newRole({
    ...memberAc.statements,
  }),
}

async function getOAuthOrganizationMembershipIds(db: Db, userId: string) {
  const memberships = await db
    .select({ id: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId))
  return memberships.map(({ id }) => id)
}

export function createBetterAuth() {
  const env = parseEnv(process.env as Record<string, string | undefined>)
  const db = initDb(env.DATABASE_URL)
  const issuer = env.AUTH_ISSUER ?? env.AUTH_BASE_URL
  const trustedOrigins = (env.AUTH_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
  // Email/password accounts verify their address before signing in. Not on
  // PR previews (throwaway test accounts), and not without an email
  // transport, where mail is only logged and nobody could verify.
  const canSendEmail = emailTransport(env) !== undefined
  const requireEmailVerification =
    canSendEmail && !isPreviewDeployment(process.env)
  // The early-access gate of hosted production (src/auth/early-access.ts).
  const inviteKeys = earlyAccessKeys(env)
  const gateNewUser = inviteKeys && earlyAccessUserCreateBefore(inviteKeys)
  // Only a hosted deployment sets its name. Self-host has no limit.
  const limitInvitationEmails = Boolean(
    process.env.DEPLOYMENT_ENVIRONMENT?.trim(),
  )
  if (!canSendEmail && !isPreviewDeployment(process.env)) {
    log.warn({
      step: "auth.email_verification",
      message:
        "Email verification is off: EMAIL_FROM_ADDRESS is not set, or SMTP_CONNECTION_URL is not set and EMAIL_TRANSPORT is not ses",
    })
  }

  return betterAuth({
    appName: "ctxpipe",
    secret: env.AUTH_SECRET,
    baseURL: env.AUTH_BASE_URL,
    basePath: "/.auth/api/v1/auth",
    // An API key cannot call the Better Auth endpoints that change keys,
    // users, or organizations, and each check of a key counts against its
    // hourly limit. A new personal API key gets its org set before the client
    // sees it.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        guardApiKeySession(ctx)
        await limitApiKeyHeader(ctx)
        // Before Better Auth looks for the account, so that the answer is the
        // same for an address that has one.
        if (ctx.path === "/sign-up/email")
          assertNameLength("user", ctx.body?.name)
        if (inviteKeys) await guardEmailSignUp(ctx, inviteKeys)
        const organizationId =
          limitInvitationEmails && (await countResentInvitation(ctx))
        return organizationId
          ? { context: { body: { ...ctx.body, organizationId } } }
          : undefined
      }),
      after: createAuthMiddleware(async (ctx) => {
        await refuseOverLimit()
        await finishNewApiKey(ctx)
      }),
    },
    disabledPaths: [
      // These give a decrypted provider token for a session token. A copy of
      // the database holds sessions, so HTTP must not reach them. The backend
      // calls `auth.api.getAccessToken`.
      "/get-access-token",
      "/refresh-token",
      // This resend of the Better Auth dashboard extends an invitation before
      // the daily limit can refuse it. An operator cancels and invites again
      // there.
      ...(limitInvitationEmails
        ? ["/dash/organization/resend-invitation"]
        : []),
    ],
    trustedOrigins: trustedOrigins.length > 0 ? trustedOrigins : undefined,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema,
      usePlural: true,
    }),
    user: {
      additionalFields: {
        onboardingCompletedAt: {
          type: "date",
          required: false,
          defaultValue: null,
          input: false,
        },
        // The ban fields of Better Auth's admin plugin (src/auth/ban.ts).
        banned: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        banReason: { type: "string", required: false, input: false },
        banExpires: { type: "date", required: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: refuseSessionOfBannedUser,
          // A banned user's session ends here, before its place is kept.
          after: async (session, context) => {
            await endSessionOfBannedUser(session)
            noteCreatedSession(session, context)
            await recordLastSignIn(session, context)
          },
        },
        update: { after: recordExtendedSessionPlace },
      },
      // Only hosted production records each sign-up for the CRM
      // (src/domain/crm-intake.ts) and gates new accounts.
      user: {
        create: {
          before: async (user, context) => {
            const name = newUserName(user.name, context?.path)
            const gated = await gateNewUser?.(user, context)
            return { data: { ...gated?.data, name } }
          },
          after: crmIntakeRecords(process.env) ? recordSignupForCrm : undefined,
        },
        update: {
          before: async (user) => assertNameLength("user", user.name),
        },
      },
    },
    /** Web cookie + DB session: keep users signed in across days (MCP OAuth access JWT TTL is separate; see oauthProvider). */
    session: {
      /** Required when `secondaryStorage` is enabled (e.g. infra `dash()`); keeps sessions in Postgres too. */
      storeSessionInDatabase: true,
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    advanced: {
      // The rate limit and the session use this address. Cloudflare, an AWS
      // load balancer and nginx append the address of their peer to
      // X-Forwarded-For, so a client can add entries only on the left. With
      // trustedProxies, Better Auth reads the list from the right. It skips
      // the loopback hop of a proxy in the same task (the preview router
      // behind cloudflared). A self-hosted proxy that sets one address still
      // works.
      ipAddress: {
        ipAddressHeaders: ["x-forwarded-for", "x-real-ip"],
        trustedProxies: ["127.0.0.0/8", "::1"],
      },
      database: {
        generateId: ({ model }) => generateObjectId(toTypeSlug(model)),
      },
    },
    emailVerification: {
      // An unverified account that signs in gets a fresh link instead of a
      // dead end; existing accounts verify this way on their next sign-in.
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        const [{ sendEmail }, { VerifyEmail }] = await Promise.all([
          import("../email/index.js"),
          import("../email/templates/verify-email.js"),
        ])
        await sendEmail(
          user.email,
          "Verify your email address",
          VerifyEmail({ url, userEmail: user.email }),
        )
      },
    },
    emailAndPassword: {
      enabled: true,
      // Better Auth then sends the link at sign-up and starts no session.
      requireEmailVerification,
      // With verification on, signing up with a taken address answers as if
      // it were new (no account enumeration), so the address's owner gets
      // the email instead: a pointer to sign in or reset the password. Never
      // a verification link, even while the account is unverified: that would
      // verify whatever password its first registrant set. Signing in sends
      // the owner a link; resetting the password verifies too.
      onExistingUserSignUp: async ({ user }, request) => {
        const body = (await request?.json().catch(() => null)) as {
          callbackURL?: unknown
        } | null
        // Sign in back to where the sign-up started, e.g. an invitation.
        const signInUrl = new URL("/.auth/sign-in", env.AUTH_BASE_URL)
        if (typeof body?.callbackURL === "string") {
          signInUrl.searchParams.set("redirectTo", body.callbackURL)
        }
        const [{ sendEmail }, { AccountExistsEmail }] = await Promise.all([
          import("../email/index.js"),
          import("../email/templates/account-exists.js"),
        ])
        await sendEmail(
          user.email,
          "You already have a ctxpipe account",
          AccountExistsEmail({
            signInUrl: signInUrl.toString(),
            resetUrl: new URL(
              "/.auth/forgot-password",
              env.AUTH_BASE_URL,
            ).toString(),
            userEmail: user.email,
          }),
        )
      },
      // A reset ends other sessions, including any held by whoever set the
      // password before the address was proven.
      revokeSessionsOnPasswordReset: true,
      // The reset link went to their inbox, which proves the address.
      onPasswordReset: async ({ user }) => {
        if (user.emailVerified) return
        await db
          .update(users)
          .set({ emailVerified: true })
          .where(eq(users.id, user.id))
      },
      sendResetPassword: async ({ user, url }) => {
        const [{ sendEmail }, { ResetPasswordEmail }] = await Promise.all([
          import("../email/index.js"),
          import("../email/templates/reset-password.js"),
        ])
        await sendEmail(
          user.email,
          "Reset your password",
          ResetPasswordEmail({ url, userEmail: user.email }),
        )
      },
    },
    account: {
      // The access and refresh tokens of the providers, with AUTH_SECRET. ID
      // tokens stay plain text. Code that writes `accounts` directly must use
      // `setTokenUtil`.
      encryptOAuthTokens: true,
      accountLinking: {
        // No `trustedProviders`: a social sign-in links to the user with the same
        // email only when the provider says that the email is verified.
        allowDifferentEmails: true,
      },
    },
    socialProviders: {
      github:
        env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
          ? {
              clientId: env.GITHUB_CLIENT_ID,
              clientSecret: env.GITHUB_CLIENT_SECRET,
              authorizationEndpoint: githubOAuthUrls(env).authorizeUrl,
              redirectURI: githubOAuthUrls(env).redirectUri,
            }
          : undefined,
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              // The early-access gate lets the team's Workspace accounts in.
              mapProfileToUser: inviteKeys ? keepGoogleHostedDomain : undefined,
            }
          : undefined,
      microsoft:
        env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET
          ? {
              clientId: env.MICROSOFT_CLIENT_ID,
              clientSecret: env.MICROSOFT_CLIENT_SECRET,
              // Microsoft issues these two optional claims. It does not issue
              // `email_verified`, and a tenant can add a claim with that name.
              // The link that a signed-in user starts needs no verified email.
              mapProfileToUser: async (profile) => ({
                emailVerified:
                  Boolean((await getOAuthState())?.link) ||
                  (profile.email !== undefined &&
                    [
                      ...(profile.verified_primary_email ?? []),
                      ...(profile.verified_secondary_email ?? []),
                    ].includes(profile.email)),
              }),
            }
          : undefined,
      atlassian:
        env.ATLASSIAN_CLIENT_ID && env.ATLASSIAN_CLIENT_SECRET
          ? {
              clientId: env.ATLASSIAN_CLIENT_ID,
              clientSecret: env.ATLASSIAN_CLIENT_SECRET,
              scope: [
                "read:jira-user",
                "read:confluence-user",
                "offline_access",
                "read:me",
                "read:account",
              ],
              // Better Auth reports each Atlassian email as not verified, and
              // Atlassian does not document this field.
              mapProfileToUser: (profile) => ({
                emailVerified:
                  "email_verified" in profile &&
                  profile.email_verified === true,
              }),
            }
          : undefined,
    },
    plugins: [
      apiKey(apiKeyPluginConfigurations),
      apiKeyLifecycleEvents(),
      bearer(),
      jwt({ adapter: { getJwks: jwksForCurrentSecret } }),
      clearUnverifiedSessionCookie(),
      twoFactor(),
      organization({
        ac: organizationAccessControl,
        roles: organizationRoles,
        // Invitation IDs are opaque UUIDv7 values delivered by email; the
        // accepting session must still match the exact invited email address.
        requireEmailVerificationOnInvitation: false,
        organizationHooks: {
          // The MCP server instructions show org slugs to the model, so a
          // slug must not carry line breaks or other text (ADR-051 §5).
          async beforeCreateOrganization({ organization, user }) {
            assertOrganizationSlug(organization.slug)
            assertNameLength("organization", organization.name)
            if (inviteKeys) await guardOrganizationCreate(user)
          },
          async beforeUpdateOrganization({ organization }) {
            assertOrganizationSlug(organization.slug)
            assertNameLength("organization", organization.name)
          },
          async beforeCreateInvitation({ organization }) {
            if (limitInvitationEmails)
              await countInvitationEmail(organization.id)
          },
          async beforeDeleteOrganization({ organization }) {
            const { purgeOrgDataBeforeAuthDelete } =
              await import("../domain/repositoryDeletion.js")
            await purgeOrgDataBeforeAuthDelete(organization.id)
          },
        },
        async sendInvitationEmail(data) {
          if (limitInvitationEmails) await countAtSend(data.invitation)
          const inviteLink = invitationEmailLink(
            env.AUTH_BASE_URL,
            data.id,
            data.email,
          )
          const [{ sendEmail }, { InvitationEmail }] = await Promise.all([
            import("../email/index.js"),
            import("../email/templates/invitation.js"),
          ])
          await sendEmail(
            data.email,
            `ctxpipe invitation on behalf of ${data.organization.name}`,
            InvitationEmail({
              inviteLink,
              inviterName: data.inviter.user.name,
              inviterEmail: data.inviter.user.email,
              organizationName: data.organization.name,
            }),
          )
        },
      }),
      passkey(),
      deviceAuthorization({
        verificationUri: "/.auth/device",
        // Only the ctxpipe CLI (packages/cli, AUTH_CLIENT_ID) starts a device
        // login. The approval page names the CLI as the client that asks
        // (GHSA-q84f-53jg-9ppm), so no other client may start one.
        validateClient: (clientId) => clientId === DEVICE_LOGIN_CLIENT_ID,
      }),
      oauthProvider({
        loginPage: "/.auth/sign-in",
        consentPage: "/.auth/consent",
        postLogin: {
          page: "/.auth/select-organization",
          async shouldRedirect({ user, session }) {
            const membershipIds = await getOAuthOrganizationMembershipIds(
              db,
              user.id,
            )
            return selectOAuthOrganizationBinding(
              membershipIds,
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null,
            ).requiresSelection
          },
          async consentReferenceId({ user, session }) {
            const membershipIds = await getOAuthOrganizationMembershipIds(
              db,
              user.id,
            )
            const submittedOrganizationIds = getOAuthConsentOrganizationIds()
            const organizationIds = resolveOAuthConsentOrganizationIds(
              membershipIds,
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null,
              submittedOrganizationIds,
            )
            if (!organizationIds) {
              throw new APIError("BAD_REQUEST", {
                error: "organization_required",
                error_description:
                  "Select a ctxpipe organization before authorizing this client.",
              })
            }
            return resolveOAuthGrantReference({
              userId: user.id,
              clientId: getOAuthRequestClientId(),
              organizationIds,
              consent: submittedOrganizationIds !== undefined,
            })
          },
        },
        customAccessTokenClaims({ referenceId }) {
          return oauthAccessTokenClaims(referenceId)
        },
        issuer,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // MCP hosts (Claude Code, Cursor) register an http loopback callback
        // and send no application_type. The default "web" refuses them.
        clientRegistrationDefaultApplicationType: "infer",
        // The RFC 8707 resources that a token can be for. Every client can ask
        // for each of them, as with validAudiences before Better Auth 1.7.
        resources: [env.AUTH_BASE_URL, `${env.AUTH_BASE_URL}/mcp`],
        enforcePerClientResources: false,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          MCP_READ_SCOPE,
          MCP_WRITE_SCOPE,
        ],
        /** A write grant gets a shorter access token than the 4h default. */
        scopeExpirations: { [MCP_WRITE_SCOPE]: "1h" },
        /** 4h — MCP hosts should still refresh via refresh_token before expiry. */
        accessTokenExpiresIn: 14_400,
        silenceWarnings: { oauthAuthServerConfig: true },
      }),
      refuseBannedOAuthSubjects(),
      auditEventHooks(),
      ...(env.BETTER_AUTH_API_KEY ? [dash()] : []),
    ],
  })
}

let betterAuthInstance: BetterAuthInstance | null = null

export function getAuth(): BetterAuthInstance {
  if (betterAuthInstance) return betterAuthInstance
  betterAuthInstance = createBetterAuth()
  return betterAuthInstance
}

export function resetBetterAuthForTests(): void {
  betterAuthInstance = null
}
