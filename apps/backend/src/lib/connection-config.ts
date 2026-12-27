import { z } from "zod"

import type { Env } from "../config/env.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "./connection-secrets.js"

/**
 * For optional nullable string fields in `connections` JSON: trim; empty after trim
 * becomes `null` so we do not store whitespace-only values as truthy.
 */
function trimNullableConnectionString(v: unknown): unknown {
  if (v == null) return v
  if (typeof v !== "string") return v
  const t = v.trim()
  return t.length > 0 ? t : null
}

/** Stored in `connections.config` for `type === "github"` (includes ciphertext fields). */
export const githubConnectionConfigStoredSchema = z.object({
  /** Set after GitHub redirects back from app installation. */
  installationId: z.number().int().optional(),
  ingestAllRepositories: z.boolean(),
  includeFutureRepos: z.boolean(),
  accountSlug: z.string().min(1).optional(),
  /** GitHub App numeric id as string (from developer settings). */
  githubAppId: z.string().min(1).optional(),
  /** URL slug for `https://github.com/apps/<slug>/installations/new`. */
  appSlug: z.string().min(1).optional(),
  /** AES-GCM ciphertext (see `encryptConnectionSecret`). */
  privateKeyEnc: z.string().min(1).optional(),
  webhookSecretEnc: z.string().min(1).optional(),
})

type GithubConnectionConfigStored = z.infer<
  typeof githubConnectionConfigStoredSchema
>

/** Plaintext slice after decrypt — never persist or return on list APIs. */
type GithubAppCredentialsPlaintext = {
  githubAppId: string
  appSlug: string
  privateKey: string
  webhookSecret: string
}

export function parseGithubConnectionStored(
  config: Record<string, unknown>,
): GithubConnectionConfigStored {
  return githubConnectionConfigStoredSchema.parse(config)
}

/** Persisted JSON for `connections.config` when `type === "github"`. */
export function serialiseGithubConnectionConfigForDb(
  input: z.input<typeof githubConnectionConfigStoredSchema>,
): Record<string, unknown> {
  return githubConnectionConfigStoredSchema.parse(input) as unknown as Record<
    string,
    unknown
  >
}

export function decodeGithubAppCredentials(
  stored: GithubConnectionConfigStored,
  env: Env,
): GithubAppCredentialsPlaintext | undefined {
  if (
    !stored.githubAppId ||
    !stored.appSlug ||
    !stored.privateKeyEnc ||
    !stored.webhookSecretEnc
  ) {
    return undefined
  }
  return {
    githubAppId: stored.githubAppId,
    appSlug: stored.appSlug,
    privateKey: decryptConnectionSecret(stored.privateKeyEnc, env),
    webhookSecret: decryptConnectionSecret(stored.webhookSecretEnc, env),
  }
}

type GithubConnectionSecretsWrite = {
  githubAppId: string
  appSlug: string
  privateKey: string
  webhookSecret: string
}

export function encodeGithubAppSecretsForDb(
  secrets: GithubConnectionSecretsWrite,
  env: Env,
): Pick<
  GithubConnectionConfigStored,
  "githubAppId" | "appSlug" | "privateKeyEnc" | "webhookSecretEnc"
> {
  return {
    githubAppId: secrets.githubAppId.trim(),
    appSlug: secrets.appSlug.trim(),
    privateKeyEnc: encryptConnectionSecret(secrets.privateKey.trim(), env),
    webhookSecretEnc: encryptConnectionSecret(
      secrets.webhookSecret.trim(),
      env,
    ),
  }
}

/** Runtime setup phases for Linear sync binding stored on `connections.config`. */
const LINEAR_SETUP_PHASES = [
  "draft",
  "awaiting_merge",
  "config_failed",
  "initial_sync",
  "sync_failed",
  "live",
] as const

export type LinearSetupPhase = (typeof LINEAR_SETUP_PHASES)[number]

/** Stored in `connections.config` for `type === "linear"`. */
export const linearConnectionConfigStoredSchema = z
  .object({
    accessTokenEnc: z.string().min(1).optional(),
    refreshTokenEnc: z.string().min(1).optional(),
    accessTokenExpiresAt: z.string().datetime().nullable().optional(),
    workspaceId: z.string().min(1).optional(),
    workspaceName: z.string().min(1).optional(),
    workspaceUrlKey: z.string().min(1).nullable().optional(),
    actorUserId: z.string().min(1).nullable().optional(),
    ownerUserId: z.string().min(1).optional(),
    oauthClientId: z.string().min(1).optional(),
    oauthClientSecretEnc: z.string().min(1).optional(),
    webhookSecretEnc: z.string().min(1).optional(),
    status: z.string().optional(),
    lastEventPayload: z.unknown().nullish(),
    /** Context repository to mirror into (sync binding; not a separate table). */
    repositoryId: z.string().min(1).nullable().optional(),
    branch: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    setupPhase: z.enum(LINEAR_SETUP_PHASES).optional(),
    pendingConfigPullUrl: z.string().nullable().optional(),
    pendingConfigPrCreating: z.boolean().optional(),
  })
  .transform((config) => ({
    ...config,
    status: config.status ?? "installed",
    repositoryId: config.repositoryId ?? null,
    branch: config.branch ?? null,
    enabled: config.enabled ?? true,
    setupPhase: config.setupPhase ?? ("draft" satisfies LinearSetupPhase),
    pendingConfigPullUrl: config.pendingConfigPullUrl ?? null,
    pendingConfigPrCreating: config.pendingConfigPrCreating ?? false,
  }))

export type LinearConnectionConfigStored = z.infer<
  typeof linearConnectionConfigStoredSchema
>

type LinearConnectionTokens = {
  accessToken: string
  refreshToken: string | null
}

export function parseLinearConnectionStored(
  config: Record<string, unknown>,
): LinearConnectionConfigStored {
  return linearConnectionConfigStoredSchema.parse(config)
}

export function serialiseLinearConnectionConfigForDb(
  input: z.input<typeof linearConnectionConfigStoredSchema>,
): Record<string, unknown> {
  return linearConnectionConfigStoredSchema.parse(input) as unknown as Record<
    string,
    unknown
  >
}

export function encodeLinearTokensForDb(
  input: LinearConnectionTokens,
  env: Env,
): Pick<LinearConnectionConfigStored, "accessTokenEnc" | "refreshTokenEnc"> {
  return {
    accessTokenEnc: encryptConnectionSecret(input.accessToken.trim(), env),
    refreshTokenEnc: input.refreshToken
      ? encryptConnectionSecret(input.refreshToken.trim(), env)
      : undefined,
  }
}

type LinearOauthAppSecretsWrite = {
  oauthClientId: string
  oauthClientSecret?: string
  webhookSecret?: string
}

export function encodeLinearOauthAppSecretsForDb(
  input: LinearOauthAppSecretsWrite,
  env: Env,
): Pick<
  LinearConnectionConfigStored,
  "oauthClientId" | "oauthClientSecretEnc" | "webhookSecretEnc"
> {
  return {
    oauthClientId: input.oauthClientId.trim(),
    ...(input.oauthClientSecret
      ? {
          oauthClientSecretEnc: encryptConnectionSecret(
            input.oauthClientSecret.trim(),
            env,
          ),
        }
      : {}),
    ...(input.webhookSecret
      ? {
          webhookSecretEnc: encryptConnectionSecret(
            input.webhookSecret.trim(),
            env,
          ),
        }
      : {}),
  }
}

export function decodeLinearOauthClientSecret(
  stored: Pick<LinearConnectionConfigStored, "oauthClientSecretEnc">,
  env: Env,
): string | undefined {
  if (!stored.oauthClientSecretEnc) return undefined
  return decryptConnectionSecret(stored.oauthClientSecretEnc, env)
}

export function decodeLinearWebhookSecret(
  stored: Pick<LinearConnectionConfigStored, "webhookSecretEnc">,
  env: Env,
): string | undefined {
  if (!stored.webhookSecretEnc) return undefined
  return decryptConnectionSecret(stored.webhookSecretEnc, env)
}

export function linearOauthAppSavedInConfig(
  stored: Pick<
    LinearConnectionConfigStored,
    "oauthClientId" | "oauthClientSecretEnc" | "webhookSecretEnc"
  >,
): boolean {
  return Boolean(
    stored.oauthClientId &&
    stored.oauthClientSecretEnc &&
    stored.webhookSecretEnc,
  )
}

export function decodeLinearTokens(
  stored: LinearConnectionConfigStored,
  env: Env,
): LinearConnectionTokens | undefined {
  if (!stored.accessTokenEnc) return undefined
  return {
    accessToken: decryptConnectionSecret(stored.accessTokenEnc, env),
    refreshToken: stored.refreshTokenEnc
      ? decryptConnectionSecret(stored.refreshTokenEnc, env)
      : null,
  }
}

/**
 * The roots of a connection that failed in the Workspace sources sync
 * (ADR-050). `tries` counts sync cycles; `countedAt` is the time of the last
 * count, so that a burst of webhook syncs counts one time.
 */
const sourceSyncFailuresSchema = z
  .record(
    z.string(),
    z.object({
      tries: z.number().int().positive(),
      detail: z.string(),
      countedAt: z.string().optional(),
    }),
  )
  .default({})
type SourceSyncFailures = z.infer<typeof sourceSyncFailuresSchema>

/**
 * The Workspace sources sync state of a connection (ADR-050): the items that
 * failed for good, so that a deleted or unreadable item stops after a bounded
 * number of tries. The key is `<kind>:<id>`, for example `service:<id>`.
 */
export const sourceSyncStateSchema = z.object({
  failures: sourceSyncFailuresSchema,
})
export type SourceSyncState = z.infer<typeof sourceSyncStateSchema>

/**
 * Count one more failed sync cycle of `key` in `failures` (changed in
 * place), and give the new entry. A key that was counted in the last hour
 * is not counted again (a burst of webhook syncs), and gives null. With
 * `count: false` (a "Sync now" sync), nothing changes, and it gives null.
 */
export function countSourceFailure(input: {
  failures: SourceSyncFailures
  key: string
  now: Date
  detail: (tries: number) => string
  count: boolean
}): { tries: number; detail: string } | null {
  const previous = input.failures[input.key]
  if (
    !input.count ||
    (previous?.countedAt &&
      input.now.getTime() - Date.parse(previous.countedAt) < 60 * 60 * 1000)
  )
    return null
  const tries = (previous?.tries ?? 0) + 1
  const detail = input.detail(tries)
  input.failures[input.key] = {
    tries,
    detail,
    countedAt: input.now.toISOString(),
  }
  return { tries, detail }
}

/**
 * The Workspace sources sync state of a Forge connection (ADR-050): the
 * cursor of each space, shared by all Workspaces, and the pages and spaces
 * that failed. The legacy `confluence_spaces` scope does not hold it.
 */
const forgeSourceSyncSchema = z.object({
  spaces: z
    .record(z.string(), z.object({ lastSyncedAt: z.string() }))
    .default({}),
  /** Keyed `space:<KEY>` or `page:<KEY>:<id>`. */
  failures: sourceSyncFailuresSchema,
})
export type ForgeSourceSync = z.infer<typeof forgeSourceSyncSchema>

/** Typed slice of `connections.config` for `type === "forge"`. */
const provisionStatusSchema = z.enum(["idle", "running", "succeeded", "failed"])

export const forgeConnectionConfigSchema = z
  .object({
    cloudId: z.string().nullable().optional(),
    installationContext: z.string().nullable().optional(),
    installationId: z.string().nullable().optional(),
    appId: z.string().nullable().optional(),
    appSystemToken: z.string().nullable().optional(),
    atlassianApiBaseUrl: z.string().nullable().optional(),
    installedByUserId: z.string().nullable().optional(),
    status: z.string().optional(),
    lastEventPayload: z.unknown().nullish(),
    /** e.g. my-site.atlassian.net (no https) for Forge `install` / CLI. */
    confluenceSiteHost: z.string().nullable().optional(),
    /** Atlassian Marketplace / hosted link to install the Forge app for this connection (non-secret). */
    confluenceForgeInstallUrl: z.string().url().nullable().optional(),
    /** Scoped Atlassian / Forge API token (operator) — same sensitivity as other secrets. */
    forgeScopedApiToken: z.string().nullable().optional(),
    /** Atlassian account email matching `forgeScopedApiToken` (Forge CLI FORGE_EMAIL). */
    forgeOperatorEmail: z.string().nullable().optional(),
    provisionStatus: provisionStatusSchema.optional(),
    provisionErrorCode: z.string().nullable().optional(),
    provisionStderr: z.string().nullable().optional(),
    provisionWorkflowRunId: z.string().nullable().optional(),
    lastProvisionAt: z.string().nullable().optional(),
    /** Atlassian 3LO OAuth app (per Forge connection) — `clientId` is non-secret; `clientSecret` is sensitive. */
    atlassianOAuthClientId: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    atlassianOAuthClientSecret: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    sourceSync: forgeSourceSyncSchema.optional(),
    /** When the user opened the Forge install: the Marketplace may still bind it. */
    installOpenedAt: z.string().nullable().optional(),
  })
  .transform((c) => ({
    ...c,
    status: c.status ?? "pending",
    provisionStatus: c.provisionStatus ?? "idle",
  }))

export type ForgeConnectionConfig = z.infer<typeof forgeConnectionConfigSchema>

/** Runtime setup phases for Notion sync binding stored on `connections.config`. */
const NOTION_SETUP_PHASES = [
  "draft",
  "awaiting_merge",
  "config_failed",
  "initial_sync",
  "sync_failed",
  "live",
] as const

export type NotionSetupPhase = (typeof NOTION_SETUP_PHASES)[number]

/** Typed slice of `connections.config` for `type === "notion"`. */
export const notionConnectionConfigSchema = z
  .object({
    /** AES-GCM ciphertext (see `encryptConnectionSecret`). */
    accessTokenEnc: z.string().min(1).optional(),
    refreshTokenEnc: z.string().min(1).optional(),
    /**
     * Legacy plaintext OAuth tokens from before Notion tokens were encrypted at
     * rest. Retained for one-release read compatibility so existing branch DBs
     * keep working; writes always populate `accessTokenEnc` / `refreshTokenEnc`
     * and drop these plaintext fields (see `decodeNotionTokens`).
     */
    accessToken: z.string().min(1).optional(),
    refreshToken: z.string().min(1).optional(),
    botId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    workspaceName: z.string().min(1).optional(),
    workspaceIcon: z.string().url().nullable().optional(),
    ownerUserId: z.string().min(1).optional(),
    status: z.string().optional(),
    lastEventPayload: z.unknown().nullish(),
    /** Context repository to mirror into (sync binding; not a separate table). */
    repositoryId: z.string().min(1).nullable().optional(),
    branch: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    setupPhase: z.enum(NOTION_SETUP_PHASES).optional(),
    pendingConfigPullUrl: z.string().nullable().optional(),
    pendingConfigPrCreating: z.boolean().optional(),
    /** Public Notion integration client id (self-host register step). */
    oauthClientId: z.string().min(1).optional(),
    /** AES-GCM ciphertext of the Notion OAuth client secret. */
    oauthClientSecretEnc: z.string().min(1).optional(),
    /** AES-GCM ciphertext of the Notion webhook verification token. */
    webhookSecretEnc: z.string().min(1).optional(),
    sourceSync: sourceSyncStateSchema.optional(),
  })
  .transform((c) => ({
    ...c,
    status: c.status ?? "installed",
    repositoryId: c.repositoryId ?? null,
    branch: c.branch ?? null,
    enabled: c.enabled ?? true,
    setupPhase: c.setupPhase ?? ("draft" satisfies NotionSetupPhase),
    pendingConfigPullUrl: c.pendingConfigPullUrl ?? null,
    pendingConfigPrCreating: c.pendingConfigPrCreating ?? false,
  }))

export type NotionConnectionConfig = z.infer<
  typeof notionConnectionConfigSchema
>

export function parseForgeConnectionConfig(
  config: Record<string, unknown>,
): ForgeConnectionConfig {
  return forgeConnectionConfigSchema.parse(config)
}

export function parseNotionConnectionConfig(
  config: Record<string, unknown>,
): NotionConnectionConfig {
  return notionConnectionConfigSchema.parse(config)
}

type NotionConnectionTokens = {
  accessToken: string
  refreshToken: string | null
}

export function encodeNotionTokensForDb(
  input: NotionConnectionTokens,
  env: Env,
): Pick<NotionConnectionConfig, "accessTokenEnc" | "refreshTokenEnc"> {
  return {
    accessTokenEnc: encryptConnectionSecret(input.accessToken.trim(), env),
    refreshTokenEnc: input.refreshToken
      ? encryptConnectionSecret(input.refreshToken.trim(), env)
      : undefined,
  }
}

/**
 * Replace legacy plaintext Notion tokens with ciphertext while preserving the
 * rest of the stored config. Returns `undefined` when no plaintext remains.
 */
export function migrateLegacyNotionTokensForDb(
  stored: NotionConnectionConfig,
  env: Env,
): Record<string, unknown> | undefined {
  if (!stored.accessToken && !stored.refreshToken) return undefined
  const {
    accessToken: legacyAccessToken,
    refreshToken: legacyRefreshToken,
    ...rest
  } = stored
  const encodedAccessToken = stored.accessTokenEnc
    ? {}
    : legacyAccessToken
      ? encodeNotionTokensForDb(
          {
            accessToken: legacyAccessToken,
            refreshToken: legacyRefreshToken ?? null,
          },
          env,
        )
      : {}
  const encodedRefreshToken =
    stored.refreshTokenEnc ||
    !legacyRefreshToken ||
    encodedAccessToken.refreshTokenEnc
      ? {}
      : {
          refreshTokenEnc: encryptConnectionSecret(
            legacyRefreshToken.trim(),
            env,
          ),
        }
  return serialiseNotionConnectionConfigForDb({
    ...rest,
    ...encodedAccessToken,
    ...encodedRefreshToken,
  })
}

export function decodeNotionTokens(
  stored: NotionConnectionConfig,
  env: Env,
): NotionConnectionTokens | undefined {
  if (stored.accessTokenEnc) {
    return {
      accessToken: decryptConnectionSecret(stored.accessTokenEnc, env),
      refreshToken: stored.refreshTokenEnc
        ? decryptConnectionSecret(stored.refreshTokenEnc, env)
        : null,
    }
  }
  // Legacy plaintext fallback for rows written before tokens were encrypted at
  // rest. New writes always populate the `*Enc` fields, so this only runs once
  // per connection until the next OAuth/refresh re-persists ciphertext.
  if (stored.accessToken) {
    return {
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken ?? null,
    }
  }
  return undefined
}

/** Safe parse of `connections.config` for `type === "forge"`. Use when JSON may be partial or legacy. */
export function tryParseForgeConnectionConfig(
  config: unknown,
): ForgeConnectionConfig | null {
  const r = forgeConnectionConfigSchema.safeParse(config)
  return r.success ? r.data : null
}

/** Persisted JSON for `connections.config` when `type === "forge"` — validates on write. */
export function serialiseForgeConnectionConfigForDb(
  input: z.input<typeof forgeConnectionConfigSchema>,
): Record<string, unknown> {
  return forgeConnectionConfigSchema.parse(input) as unknown as Record<
    string,
    unknown
  >
}

/** Persisted JSON for `connections.config` when `type === "notion"` — validates on write. */
export function serialiseNotionConnectionConfigForDb(
  input: z.input<typeof notionConnectionConfigSchema>,
): Record<string, unknown> {
  return notionConnectionConfigSchema.parse(input) as unknown as Record<
    string,
    unknown
  >
}

/** API/UI phases for Slack — derived, not persisted (no config-PR lifecycle). */
export const SLACK_SETUP_PHASES = ["draft", "live"] as const
export type SlackSetupPhase = (typeof SLACK_SETUP_PHASES)[number]

/** `live` when a context repo is bound and capture is enabled. */
export function derivedSlackSetupPhase(input: {
  repositoryId: string | null | undefined
  enabled: boolean
}): SlackSetupPhase {
  return input.repositoryId && input.enabled ? "live" : "draft"
}

/** Stored in `connections.config` for `type === "slack"` (bot token encrypted). */
export const slackConnectionConfigStoredSchema = z
  .object({
    /** AES-GCM ciphertext of the bot user OAuth token (`xoxb-…`). */
    botTokenEnc: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    teamId: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    teamName: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    botUserId: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    botHandle: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    appId: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    ownerUserId: z.preprocess(
      trimNullableConnectionString,
      z.string().nullable().optional(),
    ),
    status: z.string().optional(),
    lastEventPayload: z.unknown().nullish(),
    /** Context repository for intent capture (not a separate table). */
    repositoryId: z.string().min(1).nullable().optional(),
    branch: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .transform((c) => ({
    ...c,
    status: c.status ?? "pending",
    repositoryId: c.repositoryId ?? null,
    branch: c.branch ?? null,
    enabled: c.enabled ?? true,
  }))

type SlackConnectionConfigStored = z.infer<
  typeof slackConnectionConfigStoredSchema
>

export function parseSlackConnectionStored(
  config: Record<string, unknown>,
): SlackConnectionConfigStored {
  return slackConnectionConfigStoredSchema.parse(config)
}

/** Persisted JSON for `connections.config` when `type === "slack"`. */
export function serialiseSlackConnectionConfigForDb(
  input: z.input<typeof slackConnectionConfigStoredSchema>,
): Record<string, unknown> {
  return slackConnectionConfigStoredSchema.parse(input) as unknown as Record<
    string,
    unknown
  >
}

export function decodeSlackBotToken(
  stored: SlackConnectionConfigStored,
  env: Env,
): string | undefined {
  if (!stored.botTokenEnc) return undefined
  return decryptConnectionSecret(stored.botTokenEnc, env)
}

export function encodeSlackBotTokenForDb(botToken: string, env: Env): string {
  return encryptConnectionSecret(botToken.trim(), env)
}

/** Runtime setup phases for PagerDuty sync binding stored on `connections.config`. */
const PAGERDUTY_SETUP_PHASES = [
  "draft",
  "awaiting_merge",
  "config_failed",
  "initial_sync",
  "sync_failed",
  "live",
] as const

export type PagerdutySetupPhase = (typeof PAGERDUTY_SETUP_PHASES)[number]

const PAGERDUTY_REGIONS = ["us", "eu"] as const
export type PagerdutyRegion = (typeof PAGERDUTY_REGIONS)[number]

/** Stored in `connections.config` for `type === "pagerduty"`. */
export const pagerdutyConnectionConfigStoredSchema = z
  .object({
    accessTokenEnc: z.string().min(1).optional(),
    refreshTokenEnc: z.string().min(1).optional(),
    accessTokenExpiresAt: z.string().datetime().nullable().optional(),
    accountId: z.string().min(1),
    accountName: z.string().min(1),
    accountSubdomain: z.string().min(1),
    region: z.enum(PAGERDUTY_REGIONS),
    actorUserId: z.string().min(1).nullable().optional(),
    ownerUserId: z.string().min(1),
    status: z.string().optional(),
    repositoryId: z.string().min(1).nullable().optional(),
    branch: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    setupPhase: z.enum(PAGERDUTY_SETUP_PHASES).optional(),
    pendingConfigPullUrl: z.string().nullable().optional(),
    pendingConfigPrCreating: z.boolean().optional(),
    webhookSubscriptionId: z.string().min(1).nullable().optional(),
    webhookSecretEnc: z.string().min(1).optional(),
    oauthClientId: z.string().min(1).optional(),
    oauthClientSecretEnc: z.string().min(1).optional(),
    sourceSync: sourceSyncStateSchema.optional(),
  })
  .transform((config) => ({
    ...config,
    status: config.status ?? "installed",
    repositoryId: config.repositoryId ?? null,
    branch: config.branch ?? null,
    enabled: config.enabled ?? true,
    setupPhase: config.setupPhase ?? ("draft" satisfies PagerdutySetupPhase),
    pendingConfigPullUrl: config.pendingConfigPullUrl ?? null,
    pendingConfigPrCreating: config.pendingConfigPrCreating ?? false,
    webhookSubscriptionId: config.webhookSubscriptionId ?? null,
  }))

export type PagerdutyConnectionConfigStored = z.infer<
  typeof pagerdutyConnectionConfigStoredSchema
>

type PagerdutyConnectionTokens = {
  accessToken: string
  refreshToken: string | null
}

export function parsePagerdutyConnectionStored(
  config: Record<string, unknown>,
): PagerdutyConnectionConfigStored {
  return pagerdutyConnectionConfigStoredSchema.parse(config)
}

export function serialisePagerdutyConnectionConfigForDb(
  input: z.input<typeof pagerdutyConnectionConfigStoredSchema>,
): Record<string, unknown> {
  return pagerdutyConnectionConfigStoredSchema.parse(
    input,
  ) as unknown as Record<string, unknown>
}

export function encodePagerdutyTokensForDb(
  input: PagerdutyConnectionTokens,
  env: Env,
): Pick<PagerdutyConnectionConfigStored, "accessTokenEnc" | "refreshTokenEnc"> {
  return {
    accessTokenEnc: encryptConnectionSecret(input.accessToken.trim(), env),
    refreshTokenEnc: input.refreshToken
      ? encryptConnectionSecret(input.refreshToken.trim(), env)
      : undefined,
  }
}

export function decodePagerdutyTokens(
  stored: PagerdutyConnectionConfigStored,
  env: Env,
): PagerdutyConnectionTokens | undefined {
  if (!stored.accessTokenEnc) return undefined
  return {
    accessToken: decryptConnectionSecret(stored.accessTokenEnc, env),
    refreshToken: stored.refreshTokenEnc
      ? decryptConnectionSecret(stored.refreshTokenEnc, env)
      : null,
  }
}

export function encodePagerdutyWebhookSecretForDb(
  secret: string,
  env: Env,
): string {
  return encryptConnectionSecret(secret.trim(), env)
}

export type PagerdutyOAuthAppCreds = {
  clientId: string
  clientSecret: string
}

export function encodePagerdutyOAuthClientSecretForDb(
  secret: string,
  env: Env,
): string {
  return encryptConnectionSecret(secret.trim(), env)
}

export function envHasPagerdutyOAuthApp(env: Env): boolean {
  return Boolean(env.PAGERDUTY_CLIENT_ID && env.PAGERDUTY_CLIENT_SECRET)
}

/** Row app first, then the optional hosted deployment app. */
export function resolvePagerdutyOAuthAppCreds(
  stored:
    | {
        oauthClientId?: string | null
        oauthClientSecretEnc?: string | null
      }
    | undefined,
  env: Env,
): PagerdutyOAuthAppCreds | undefined {
  if (stored?.oauthClientId && stored.oauthClientSecretEnc) {
    const clientSecret = decryptConnectionSecret(
      stored.oauthClientSecretEnc,
      env,
    )
    if (clientSecret) {
      return { clientId: stored.oauthClientId, clientSecret }
    }
  }
  if (env.PAGERDUTY_CLIENT_ID && env.PAGERDUTY_CLIENT_SECRET) {
    return {
      clientId: env.PAGERDUTY_CLIENT_ID,
      clientSecret: env.PAGERDUTY_CLIENT_SECRET,
    }
  }
  return undefined
}

export function pagerdutyOauthConfigured(
  stored:
    | {
        oauthClientId?: string | null
        oauthClientSecretEnc?: string | null
      }
    | undefined,
  env: Env,
): boolean {
  return resolvePagerdutyOAuthAppCreds(stored, env) != null
}

/**
 * Stored in `connections.config` for `type === "buildkite"` (ADR-057).
 * Buildkite has no OAuth app for other products, so an organization owner or
 * admin pastes an API access token. The webhook token is the one that
 * Buildkite shows for the webhook that the admin adds. Both are
 * connection-specific secrets.
 */
export const buildkiteConnectionConfigStoredSchema = z.object({
  organizationSlug: z.string().min(1),
  apiTokenEnc: z.string().min(1),
  webhookTokenEnc: z.string().min(1).optional(),
  status: z.enum(["installed", "revoked"]),
  sourceSync: sourceSyncStateSchema.optional(),
})

export type BuildkiteConnectionConfigStored = z.infer<
  typeof buildkiteConnectionConfigStoredSchema
>

/**
 * Stored in `connections.config` for `type === "plain"` (ADR-059). The
 * machine-user API key and the token of the webhook target that ctxpipe
 * created are encrypted.
 */
export const plainConnectionConfigStoredSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  apiKeyEnc: z.string().min(1),
  status: z.enum(["installed", "revoked"]),
  webhookTargetId: z.string().min(1).optional(),
  webhookTokenEnc: z.string().min(1).optional(),
  sourceSync: sourceSyncStateSchema.optional(),
})

export type PlainConnectionConfigStored = z.infer<
  typeof plainConnectionConfigStoredSchema
>

/**
 * Stored in `connections.config` for `type === "google-drive"` (ADR-086). A
 * row exists only after a person connected a Google account.
 */
export const googleDriveConnectionConfigStoredSchema = z.object({
  /** The `permissionId` of the Google account. A reconnect must match it. */
  accountId: z.string().min(1),
  accountName: z.string(),
  /** The person who connected the account. Only they can pick files. */
  ownerUserId: z.string().min(1),
  accessTokenEnc: z.string().min(1),
  refreshTokenEnc: z.string().min(1),
  accessTokenExpiresAt: z.string().datetime(),
  status: z.enum(["installed", "revoked"]),
  /** The files that the owner picked for this organization. */
  pickedFiles: z.array(z.object({ id: z.string(), name: z.string() })),
  sourceSync: sourceSyncStateSchema.optional(),
})

export type GoogleDriveConnectionConfigStored = z.infer<
  typeof googleDriveConnectionConfigStoredSchema
>

/**
 * Where the last sync of the work items of one Azure DevOps project ended
 * (ADR-089). The next sync reads only the later changes, but only when the
 * files in the repository are the files of that sync (`files`).
 */
const azureDevOpsCheckpointSchema = z.object({
  /** The time of Azure DevOps at the start of the sync. */
  changedSince: z.string(),
  /** A hash of the paths and the contents of all files of the project. */
  files: z.string(),
  /**
   * The newest work item that did not fit into the limit, and its size. No
   * older one has a file.
   */
  cut: z.object({ id: z.number(), bytes: z.number() }).optional(),
  /** Work items that the next sync reads again, for example after a failed download. */
  retryIds: z.array(z.number()),
})
export type AzureDevOpsCheckpoint = z.infer<typeof azureDevOpsCheckpointSchema>

/**
 * Where the last sync of the pages, or of one document library, of a
 * SharePoint site ended (ADR-090). It counts only when the files in the
 * repository are the files of that sync (`files`).
 */
const sharePointCheckpointSchema = z.object({
  /** A hash of the paths and the contents of all files of the content. */
  files: z.string(),
  /** A library: the link of Microsoft Graph that gives the later changes. */
  deltaLink: z.string().optional(),
  /** A library: a hash of the names and the places of its folders. */
  folders: z.string().optional(),
  /** Pages: the newest time of a change that the sync saw. */
  changedSince: z.string().optional(),
  /** Changed items that the sync could not read. Their old files stay. */
  retryIds: z.array(z.string()),
  /** False when the sync stopped before it read each item. */
  isComplete: z.boolean(),
})
export type SharePointCheckpoint = z.infer<typeof sharePointCheckpointSchema>

/**
 * Stored in `connections.config` for each connector that signs in with
 * Microsoft Entra ID (ADR-089). A row exists only after a person connected a
 * Microsoft account.
 */
export const microsoftConnectionConfigStoredSchema = z.object({
  /** The Entra tenant (`tid`). The connection never changes to another one. */
  tenantId: z.string().min(1),
  /** The object id (`oid`) of the person in the tenant. */
  accountId: z.string().min(1),
  accountName: z.string(),
  accessTokenEnc: z.string().min(1),
  refreshTokenEnc: z.string().min(1),
  accessTokenExpiresAt: z.string().datetime(),
  status: z.enum(["installed", "revoked"]),
  sourceSync: sourceSyncStateSchema.optional(),
  /**
   * Azure DevOps only, by the root path of the work items of a project. A
   * reconnect removes them: another person can see other work items.
   */
  checkpoints: z.record(z.string(), azureDevOpsCheckpointSchema).optional(),
  /** SharePoint only, by the root path. A reconnect removes them too. */
  sharePointCheckpoints: z
    .record(z.string(), sharePointCheckpointSchema)
    .optional(),
})

export type MicrosoftConnectionConfigStored = z.infer<
  typeof microsoftConnectionConfigStoredSchema
>
