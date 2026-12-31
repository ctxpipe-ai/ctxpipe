import { APIError } from "better-auth/api"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { App, Octokit, RequestError } from "octokit"
import { z } from "zod"

import { getAuth } from "../auth/config.js"
import type { Env } from "../config/env.js"
import { getOrgDb, getSystemDb, withOrgDbContext } from "../db/client.js"
import { accounts, members, organizations } from "../db/schema/auth.js"
import {
  CONNECTION_TYPE_GITHUB,
  connections,
} from "../db/schema/connections.js"
import { repositories } from "../db/schema/repositories.js"
import { repoReadCloneTokenRequest } from "../domain/workspaces/clone-credentials.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../domain/workspaces/write-status.js"
import {
  decodeGithubAppCredentials,
  encodeGithubAppSecretsForDb,
  parseGithubConnectionStored,
  serialiseGithubConnectionConfigForDb,
} from "../lib/connection-config.js"
import { generateObjectId } from "../lib/id.js"
import { log } from "../observability/logger.js"
import {
  deleteConnectionDirectory,
  listConnectionDirectoryByGithubInstallationId,
  loadConnectionViaDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"
import {
  type ConnectionRow,
  type GitHubInstallationShape,
  githubConnectionToShape,
  githubRowHasOwnApp,
  githubShapeToConfig,
  mergeGithubConnectionConfig,
} from "./connection-rows.js"
import {
  detachWorkspaceConnection,
  invalidateLinkedReadBindings,
} from "./workspaces.js"

/** @deprecated Alias for callers importing `GitHubInstallation`. */
export type GitHubInstallation = GitHubInstallationShape

export function normalisePrivateKey(pem: string): string {
  const t = pem.trim()
  return t.includes("\\n") ? t.replace(/\\n/g, "\n") : t
}

const appCache = new Map<string, App>()

/** Drop cached Octokit App instances when connection credentials or app id may have changed. */
export function invalidateGithubAppCacheForConnection(connectionId: string) {
  for (const key of appCache.keys()) {
    if (key.startsWith(`${connectionId}:`)) {
      appCache.delete(key)
    }
  }
}

function buildAppForConnection(row: ConnectionRow, env: Env): App {
  const stored = parseGithubConnectionStored(
    row.config as Record<string, unknown>,
  )
  // A row without its own App is on the deployment App, also when it stores a
  // copy of the deployment App's credentials. It signs with the env key, so a
  // rotated GITHUB_PRIVATE_KEY reaches the rows that still hold an old copy.
  const onDeploymentApp =
    !githubRowHasOwnApp(row, env) && Boolean(env.GITHUB_PRIVATE_KEY?.trim())
  const fromRow = onDeploymentApp
    ? undefined
    : decodeGithubAppCredentials(stored, env)
  let appId: string | undefined
  let privateKey: string | undefined

  if (fromRow) {
    appId = fromRow.githubAppId
    privateKey = normalisePrivateKey(fromRow.privateKey)
  } else {
    appId = env.GITHUB_APP_ID
    const privateKeyRaw = env.GITHUB_PRIVATE_KEY?.trim()
    if (appId && privateKeyRaw) {
      privateKey = normalisePrivateKey(privateKeyRaw)
    }
  }

  if (!appId || !privateKey) {
    throw new Error(
      "GitHub App credentials are not configured for this connection. Complete the GitHub connector setup or set GITHUB_APP_ID and GITHUB_PRIVATE_KEY for legacy rows.",
    )
  }

  const cacheKey = `${row.id}:${appId}`
  const hit = appCache.get(cacheKey)
  if (hit) return hit
  const app = new App({ appId, privateKey })
  appCache.set(cacheKey, app)
  return app
}

async function loadGithubConnectionRow(
  orgId: string,
  connectionId: string,
): Promise<ConnectionRow | undefined> {
  return withOrgDbContext(orgId, async () => {
    const [row] = await getOrgDb()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .limit(1)
    return row
  })
}

/** Load raw `connections` row for org GitHub connector (for credentials checks, capabilities). */
export async function getGithubConnectionRow(
  orgId: string,
  connectionId: string,
): Promise<ConnectionRow | undefined> {
  return loadGithubConnectionRow(orgId, connectionId)
}

/** Load GitHub connection row by id (any org) — for webhook routes keyed by connection id. */
export async function getGithubConnectionRowByConnectionId(
  connectionId: string,
): Promise<ConnectionRow | undefined> {
  const row = await loadConnectionViaDirectory(connectionId)
  return row?.type === CONNECTION_TYPE_GITHUB ? row : undefined
}

/**
 * Secret for a connection's own webhook endpoint. Only a connection with its
 * own complete App credentials has one; a connection on the deployment's App
 * gets events only from the deployment webhook, so a deployment-signed body
 * replayed to its URL is refused.
 */
export async function getWebhookSecretForGithubConnection(
  connectionId: string,
  env: Env,
): Promise<string | undefined> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_GITHUB) return undefined
  const stored = parseGithubConnectionStored(
    row.config as Record<string, unknown>,
  )
  const fromRow = decodeGithubAppCredentials(stored, env)
  if (!fromRow) return undefined
  // A stored copy of the deployment App's credentials takes the deployment's
  // current secret, as it takes the env key in buildAppForConnection.
  return !githubRowHasOwnApp(row, env) && env.GITHUB_WEBHOOK_SECRET
    ? env.GITHUB_WEBHOOK_SECRET
    : fromRow.webhookSecret
}

export async function createDraftGithubConnection(input: {
  orgId: string
  env: Env
  githubAppId: string
  appSlug: string
  privateKey: string
  webhookSecret: string
}): Promise<GitHubInstallationShape> {
  const id = generateObjectId("con")
  const enc = encodeGithubAppSecretsForDb(
    {
      githubAppId: input.githubAppId,
      appSlug: input.appSlug,
      privateKey: input.privateKey,
      webhookSecret: input.webhookSecret,
    },
    input.env,
  )
  const config = serialiseGithubConnectionConfigForDb({
    ingestAllRepositories: false,
    includeFutureRepos: false,
    ...enc,
  })
  const row = await withOrgDbContext(input.orgId, async () => {
    const [created] = await getOrgDb()
      .insert(connections)
      .values({
        id,
        orgId: input.orgId,
        type: CONNECTION_TYPE_GITHUB,
        config,
      })
      .returning()
    return created
  })
  if (!row) throw new Error("Failed to create github connection")
  await upsertConnectionDirectory(row)
  return githubConnectionToShape(row)
}

/** Inserts a GitHub connection row with no app credentials so the webhook URL is known before secrets are saved. */
export async function createPlaceholderGithubConnection(input: {
  orgId: string
}): Promise<GitHubInstallationShape> {
  const id = generateObjectId("con")
  const config = serialiseGithubConnectionConfigForDb({
    ingestAllRepositories: false,
    includeFutureRepos: false,
  })
  const row = await withOrgDbContext(input.orgId, async () => {
    const [created] = await getOrgDb()
      .insert(connections)
      .values({
        id,
        orgId: input.orgId,
        type: CONNECTION_TYPE_GITHUB,
        config,
      })
      .returning()
    return created
  })
  if (!row) throw new Error("Failed to create placeholder github connection")
  await upsertConnectionDirectory(row)
  return githubConnectionToShape(row)
}

/** Persist encrypted GitHub App credentials onto an existing placeholder or draft row. */
export async function completeGithubDraftCredentials(input: {
  orgId: string
  connectionId: string
  env: Env
  githubAppId: string
  appSlug: string
  privateKey: string
  webhookSecret: string
}): Promise<GitHubInstallationShape | undefined> {
  const row = await loadGithubConnectionRow(input.orgId, input.connectionId)
  if (!row) return undefined
  const enc = encodeGithubAppSecretsForDb(
    {
      githubAppId: input.githubAppId,
      appSlug: input.appSlug,
      privateKey: input.privateKey,
      webhookSecret: input.webhookSecret,
    },
    input.env,
  )
  const merged = mergeGithubConnectionConfig(
    row.config as Record<string, unknown>,
    enc,
  )
  const updated = await withOrgDbContext(input.orgId, async () => {
    const [result] = await getOrgDb()
      .update(connections)
      .set({ config: merged, updatedAt: new Date() })
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.orgId, input.orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .returning()
    return result
  })
  if (!updated) return undefined
  await upsertConnectionDirectory(updated)
  invalidateGithubAppCacheForConnection(input.connectionId)
  return githubConnectionToShape(updated)
}

export async function registerInstallationOnConnection(input: {
  orgId: string
  connectionId: string
  installationId: number
  env: Env
}): Promise<GitHubInstallationShape | undefined> {
  const row = await loadGithubConnectionRow(input.orgId, input.connectionId)
  if (!row) return undefined
  const merged = mergeGithubConnectionConfig(
    row.config as Record<string, unknown>,
    { installationId: input.installationId },
  )
  const updated = await withOrgDbContext(input.orgId, async () => {
    const [result] = await getOrgDb()
      .update(connections)
      .set({ config: merged, updatedAt: new Date() })
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.orgId, input.orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .returning()
    return result
  })
  if (!updated) return undefined
  await upsertConnectionDirectory(updated)
  invalidateGithubAppCacheForConnection(input.connectionId)
  let shape = githubConnectionToShape(updated)
  shape =
    (await refreshGithubConnectionAccountSlug(
      input.orgId,
      input.connectionId,
      input.env,
    )) ?? shape
  return shape
}

export async function upsertInstallation(
  orgId: string,
  installationId: number,
  env: Env,
): Promise<GitHubInstallationShape> {
  const result = await withOrgDbContext(orgId, async () => {
    const db = getOrgDb()
    const [existing] = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
          sql`(${connections.config}->>'installationId')::int = ${installationId}`,
        ),
      )
      .limit(1)
    if (existing) {
      const [row] = await db
        .update(connections)
        .set({ updatedAt: new Date() })
        .where(eq(connections.id, existing.id))
        .returning()
      if (!row) throw new Error("Failed to upsert github installation")
      return { row, draft: undefined }
    }
    const drafts = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
          sql`(${connections.config}->>'installationId') is null`,
          sql`(${connections.config}->>'privateKeyEnc') is not null`,
        ),
      )
      .orderBy(connections.createdAt)
    if (drafts.length === 1 && drafts[0]) {
      return { row: undefined, draft: drafts[0] }
    }
    const id = generateObjectId("con")
    const config = githubShapeToConfig({
      installationId,
      ingestAllRepositories: false,
      includeFutureRepos: false,
      appSlug: null,
    })
    const [row] = await db
      .insert(connections)
      .values({
        id,
        orgId,
        type: CONNECTION_TYPE_GITHUB,
        config,
      })
      .returning()
    if (!row) throw new Error("Failed to upsert github installation")
    return { row, draft: undefined }
  })
  if (result.draft) {
    return (
      (await registerInstallationOnConnection({
        orgId,
        connectionId: result.draft.id,
        installationId,
        env,
      })) ?? githubConnectionToShape(result.draft)
    )
  }
  const row = result.row
  if (!row) throw new Error("Failed to upsert github installation")
  await upsertConnectionDirectory(row)
  invalidateGithubAppCacheForConnection(row.id)
  return githubConnectionToShape(row)
}

export async function listGithubConnectionsForOrg(
  orgId: string,
): Promise<GitHubInstallationShape[]> {
  return withOrgDbContext(orgId, async () => {
    const rows = await getOrgDb()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .orderBy(connections.createdAt)
    return rows.map(githubConnectionToShape)
  })
}

export async function listGithubConnectionRowsForOrg(
  orgId: string,
): Promise<ConnectionRow[]> {
  return withOrgDbContext(orgId, () =>
    getOrgDb()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .orderBy(connections.createdAt),
  )
}

export async function getGithubInstallationByConnectionId(
  orgId: string,
  connectionId: string,
): Promise<GitHubInstallationShape | undefined> {
  const row = await loadGithubConnectionRow(orgId, connectionId)
  return row ? githubConnectionToShape(row) : undefined
}

export async function deleteGithubConnectionById(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const row = await withOrgDbContext(orgId, async () => {
    const db = getOrgDb()
    const [connection] = await db
      .select({ id: connections.id })
      .from(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .for("update")
    if (!connection) return undefined
    const linkedRepositories = await db
      .select({ gitUrl: repositories.gitUrl })
      .from(repositories)
      .where(eq(repositories.githubConnectionId, connectionId))
    await detachWorkspaceConnection(connectionId)
    await invalidateLinkedReadBindings(
      linkedRepositories.map((row) => row.gitUrl),
    )
    const [removed] = await db
      .delete(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .returning({ id: connections.id })
    return removed
  })
  if (row) await deleteConnectionDirectory(connectionId)
  return Boolean(row)
}

export const MULTIPLE_GITHUB_CONNECTIONS_MESSAGE =
  "Multiple GitHub connections for this organization; specify connectionId query parameter"

type ResolveGithubInstallationResult =
  | { status: "ok"; installation: GitHubInstallationShape }
  | { status: "none" }
  | { status: "ambiguous" }

export async function resolveGithubInstallationForOrgDetailed(
  orgId: string,
  connectionId?: string | null,
): Promise<ResolveGithubInstallationResult> {
  if (connectionId) {
    const installation = await getGithubInstallationByConnectionId(
      orgId,
      connectionId,
    )
    return installation ? { status: "ok", installation } : { status: "none" }
  }
  const list = await listGithubConnectionsForOrg(orgId)
  if (list.length === 0) return { status: "none" }
  const onlyInstallation = list[0]
  if (list.length === 1 && onlyInstallation) {
    return { status: "ok", installation: onlyInstallation }
  }
  return { status: "ambiguous" }
}

/** Resolve org GitHub connection: explicit `connectionId`, or the only row when exactly one. */
async function resolveGithubInstallationForOrg(
  orgId: string,
  connectionId?: string | null,
): Promise<GitHubInstallationShape | undefined> {
  const r = await resolveGithubInstallationForOrgDetailed(orgId, connectionId)
  return r.status === "ok" ? r.installation : undefined
}

export async function orgHasAnyGithubConnection(
  orgId: string,
): Promise<boolean> {
  return withOrgDbContext(orgId, async () => {
    const [row] = await getOrgDb()
      .select({ id: connections.id })
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
          sql`${connections.config}->>'installationId' is not null`,
        ),
      )
      .limit(1)
    return Boolean(row)
  })
}

/**
 * Connections a GitHub webhook for `githubInstallationId` reaches. A
 * connection-specific webhook reaches only that connection. The deployment
 * webhook reaches only connections that use the deployment's App: a
 * connection with credentials of another App gets events from its own
 * endpoint. A stored copy of the deployment App's credentials is the
 * deployment's App.
 */
export async function listInstallationsByGithubInstallationId(
  githubInstallationId: number,
  githubConnectionId: string | undefined,
  env: Env,
): Promise<GitHubInstallationShape[]> {
  const directoryRows =
    await listConnectionDirectoryByGithubInstallationId(githubInstallationId)
  const rows = await Promise.all(
    directoryRows.map((directoryRow) =>
      loadConnectionViaDirectory(directoryRow.connectionId),
    ),
  )
  return rows
    .filter((row): row is ConnectionRow => row?.type === CONNECTION_TYPE_GITHUB)
    .filter((row) =>
      githubConnectionId
        ? row.id === githubConnectionId
        : !githubRowHasOwnApp(row, env),
    )
    .map(githubConnectionToShape)
}

export async function getOrganizationSlugForInstallationByUser(
  userId: string,
  installationId: number,
): Promise<string | undefined> {
  const db = getSystemDb()
  const directoryRows =
    await listConnectionDirectoryByGithubInstallationId(installationId)
  const orgIds = [...new Set(directoryRows.map((row) => row.orgId))]
  if (orgIds.length === 0) return undefined
  const [row] = await db
    .select({ orgSlug: organizations.slug })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .where(
      and(eq(members.userId, userId), inArray(members.organizationId, orgIds)),
    )
    .limit(1)
  return row?.orgSlug
}

export async function updateInstallationOptions(
  orgId: string,
  connectionId: string,
  options: {
    ingestAllRepositories: boolean
    includeFutureRepos: boolean
  },
): Promise<GitHubInstallationShape | undefined> {
  const row = await loadGithubConnectionRow(orgId, connectionId)
  if (!row) return undefined
  const shape = githubConnectionToShape(row)
  const config = mergeGithubConnectionConfig(
    row.config as Record<string, unknown>,
    {
      ingestAllRepositories: options.ingestAllRepositories,
      includeFutureRepos: options.includeFutureRepos,
      installationId: shape.installationId ?? undefined,
      accountSlug: shape.accountSlug ?? undefined,
    },
  )
  const updated = await withOrgDbContext(orgId, async () => {
    const [result] = await getOrgDb()
      .update(connections)
      .set({ config, updatedAt: new Date() })
      .where(eq(connections.id, row.id))
      .returning()
    return result
  })
  if (!updated) return undefined
  await upsertConnectionDirectory(updated)
  return githubConnectionToShape(updated)
}

/**
 * A current GitHub user token for `userId` from their most recently linked
 * GitHub account, refreshed when expired. `undefined` when no account is
 * linked, GitHub sign-in is not configured, or the token cannot be refreshed.
 */
export async function getGithubUserAccessToken(
  userId: string,
): Promise<string | undefined> {
  const db = getSystemDb()
  const [row] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "github")))
    .orderBy(desc(accounts.updatedAt), accounts.id)
    .limit(1)
  if (!row) return undefined
  try {
    const { accessToken } = await getAuth().api.getAccessToken({
      body: { userId, accountId: row.id },
    })
    return accessToken || undefined
  } catch (e) {
    if (e instanceof APIError) return undefined
    throw e
  }
}

/**
 * Whether GitHub says that the installation does not exist. An answer that
 * does not settle it (a rate limit, refused credentials, no answer) throws.
 */
export async function githubInstallationIsGone(
  row: ConnectionRow,
  installationId: number,
  env: Env,
): Promise<boolean> {
  try {
    await buildAppForConnection(row, env).octokit.rest.apps.getInstallation({
      installation_id: installationId,
    })
    return false
  } catch (e) {
    if (e instanceof RequestError && e.status === 404) return true
    throw e
  }
}

/**
 * Whether the App behind `row` (its own credentials, else the deployment's)
 * owns `installationId`. Asked with the App's JWT, so it proves the caller
 * holds that App's private key.
 */
export async function githubAppOwnsInstallation(
  row: ConnectionRow,
  installationId: number,
  env: Env,
): Promise<boolean> {
  try {
    await buildAppForConnection(row, env).octokit.rest.apps.getInstallation({
      installation_id: installationId,
    })
    return true
  } catch (e) {
    // Another App's installation, or credentials GitHub (or JWT signing) rejects.
    if (e instanceof RequestError && e.status >= 500) throw e
    return false
  }
}

type GitHubRepoItem = {
  id: number
  full_name: string
  html_url: string
  clone_url: string
  name: string
  default_branch: string
  created_at: string | null
  pushed_at: string | null
}

let cachedApp: App | undefined

/** Prefer REST `login`, then `slug` (matches `searchReposForInstallation` / GitHub account shapes). */
function accountSlugFromGithubInstallationAccount(
  account: { login?: string | null; slug?: string | null } | null | undefined,
): string | undefined {
  if (!account) return undefined
  if ("login" in account && account.login) return account.login
  if ("slug" in account && account.slug) return account.slug
  return undefined
}

function getGitHubAppFromEnv(env: Env): App {
  if (cachedApp) return cachedApp
  const appId = env.GITHUB_APP_ID
  const privateKeyRaw = env.GITHUB_PRIVATE_KEY?.trim()
  if (!appId || !privateKeyRaw) {
    const missing = [
      !appId ? "GITHUB_APP_ID" : null,
      !privateKeyRaw ? "GITHUB_PRIVATE_KEY" : null,
    ].filter((value): value is string => value != null)
    throw new Error(
      `GitHub App is not configured: missing ${missing.join(", ")}.`,
    )
  }
  const privateKey = normalisePrivateKey(privateKeyRaw)
  cachedApp = new App({ appId, privateKey })
  return cachedApp
}

async function fetchInstallationAccountSlug(
  installationId: number,
  env: Env,
  connectionRow?: ConnectionRow,
): Promise<string | undefined> {
  try {
    const app = connectionRow
      ? buildAppForConnection(connectionRow, env)
      : getGitHubAppFromEnv(env)
    const octokit = await app.getInstallationOctokit(installationId)
    const { data } = await octokit.rest.apps.getInstallation({
      installation_id: installationId,
    })
    return accountSlugFromGithubInstallationAccount(data.account)
  } catch {
    return undefined
  }
}

export async function refreshGithubConnectionAccountSlug(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GitHubInstallationShape | undefined> {
  const installation = await getGithubInstallationByConnectionId(
    orgId,
    connectionId,
  )
  if (!installation) return undefined
  if (installation.installationId == null) return installation
  if (installation.accountSlug) return installation

  const row = await loadGithubConnectionRow(orgId, connectionId)
  if (!row) return installation

  const slug = await fetchInstallationAccountSlug(
    installation.installationId,
    env,
    row,
  )
  if (!slug) return installation

  const config = mergeGithubConnectionConfig(
    row.config as Record<string, unknown>,
    {
      accountSlug: slug,
      installationId: installation.installationId,
      ingestAllRepositories: installation.ingestAllRepositories,
      includeFutureRepos: installation.includeFutureRepos,
    },
  )
  const updated = await withOrgDbContext(orgId, async () => {
    const [result] = await getOrgDb()
      .update(connections)
      .set({ config, updatedAt: new Date() })
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITHUB),
        ),
      )
      .returning()
    return result
  })
  if (!updated)
    throw new Error("GitHub connection was removed during account refresh")
  await upsertConnectionDirectory(updated)
  invalidateGithubAppCacheForConnection(connectionId)
  return githubConnectionToShape(updated)
}

type RepositoryInstallationScope = {
  repoFullName: string
  permissions: {
    metadata: "read"
    contents?: "read" | "write"
    pull_requests?: "read" | "write"
    issues?: "read"
  }
}

export async function getInstallationOctokitForOrg(
  orgId: string,
  env: Env,
  githubConnectionId: string | undefined,
  scope: RepositoryInstallationScope,
) {
  const installation = githubConnectionId
    ? await getGithubInstallationByConnectionId(orgId, githubConnectionId)
    : await resolveGithubInstallationForOrg(orgId, null)
  if (!installation || installation.installationId == null) return undefined
  const id = githubConnectionId ?? installation.id
  const row = await loadGithubConnectionRow(orgId, id)
  if (!row) return undefined
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(installation.installationId)
  const { token } = (await octokit.auth({
    type: "installation",
    repositoryNames: repoReadCloneTokenRequest(scope.repoFullName)
      .repositoryNames,
    permissions: scope.permissions,
  })) as { token: string }
  return {
    installation,
    octokit: new Octokit({ auth: token }),
    appBotLogin: () => appBotLogin(app),
  }
}

const appBotLogins = new WeakMap<App, Promise<string>>()

/**
 * The GitHub login of the App (`<slug>[bot]`): the author of each pull
 * request that the App opens. GitHub gives the slug of each App on
 * `GET /app`, also when the connection did not store it. One call for each
 * App credential.
 */
function appBotLogin(app: App): Promise<string> {
  const known = appBotLogins.get(app)
  if (known) return known
  const login = app.octokit.request("GET /app").then(({ data }) => {
    if (!data?.slug) throw new Error("GitHub did not give the App slug")
    return `${data.slug}[bot]`
  })
  // Do not keep a failure: the next call asks GitHub again.
  login.catch(() => appBotLogins.delete(app))
  appBotLogins.set(app, login)
  return login
}

export async function userCanAccessInstallation(
  accessToken: string,
  installationId: number,
): Promise<boolean> {
  const octokit = new Octokit({ auth: accessToken })

  const perPage = 100
  for (let page = 1; page <= 10; page += 1) {
    const { data } =
      await octokit.rest.apps.listInstallationsForAuthenticatedUser({
        per_page: perPage,
        page,
      })
    const installations = data.installations ?? []
    if (installations.some((i) => i.id === installationId)) return true
    if (installations.length < perPage) return false
  }

  return false
}

export function isGithubInstallationTokenError(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as { status?: number }).status
      : undefined
  const message = error instanceof Error ? error.message : String(error)
  return (
    status === 404 ||
    message.includes("create-an-installation-access-token-for-an-app")
  )
}

/**
 * Read metadata with a repository-scoped credential of the same scope as native
 * Git. The token is new: a cached one can be older than an access change.
 */
export async function getRepoReadOctokit(
  orgId: string,
  env: Env,
  input: { githubConnectionId?: string; repoFullName: string },
) {
  const token = await getRepoReadCloneToken(orgId, env, {
    ...input,
    fresh: true,
  })
  if (!token) return undefined
  return new Octokit({
    auth: token,
    // The retry plugin retries a 429 with its own 1, 4 and 9 s backoff, and it
    // ignores `retry-after`. Only the throttle plugin handles a 429: it waits
    // for `retry-after`, once, and only when that wait is short.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
    throttle: {
      onRateLimit: (
        retryAfter: number,
        options: { request: { retryCount: number } },
      ) => options.request.retryCount === 0 && retryAfter <= 10,
      onSecondaryRateLimit: (
        retryAfter: number,
        options: { request: { retryCount: number } },
      ) => options.request.retryCount === 0 && retryAfter <= 10,
    },
  })
}

/** App-authenticated permission inspection issues no installation write credential. */
export async function getGithubAppInstallationPermissions(
  orgId: string,
  env: Env,
  githubConnectionId?: string,
) {
  const installation = githubConnectionId
    ? await getGithubInstallationByConnectionId(orgId, githubConnectionId)
    : await resolveGithubInstallationForOrg(orgId, null)
  if (!installation?.installationId) return null
  const row = await loadGithubConnectionRow(orgId, installation.id)
  if (!row) return null
  return grantedInstallationPermissions(row, env, installation.installationId)
}

async function grantedInstallationPermissions(
  row: ConnectionRow,
  env: Env,
  installationId: number,
) {
  const { data } = await buildAppForConnection(row, env).octokit.request(
    "GET /app/installations/{installation_id}",
    { installation_id: installationId },
  )
  return data.permissions
}

export async function getRepoReadCloneToken(
  orgId: string,
  env: Env,
  input: {
    githubConnectionId?: string
    repoFullName: string
    /** A new token that is not in the shared cache, so the caller can revoke it. */
    fresh?: boolean
    /** Replace the cached token: GitHub can have revoked it. */
    refresh?: boolean
  },
): Promise<string | undefined> {
  const installation = input.githubConnectionId
    ? await getGithubInstallationByConnectionId(orgId, input.githubConnectionId)
    : await resolveGithubInstallationForOrg(orgId, null)
  if (!installation || installation.installationId == null) return undefined
  const id = input.githubConnectionId ?? installation.id
  const row = await loadGithubConnectionRow(orgId, id)
  if (!row) return undefined
  const request = repoReadCloneTokenRequest(input.repoFullName)
  if (input.fresh)
    return mintUncachedInstallationToken(
      row,
      env,
      installation.installationId,
      {
        repositories: request.repositoryNames,
        permissions: request.permissions,
      },
    )
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(installation.installationId)
  const { token } = (await octokit.auth({
    type: "installation",
    repositoryNames: request.repositoryNames,
    permissions: request.permissions,
    refresh: input.refresh,
  })) as { token: string }
  return token
}

/**
 * A new installation token that never enters Octokit's token cache. Use it
 * for a token that is revoked later: a revoked token in the shared cache
 * would reach every other reader of the same scope until it expires.
 */
async function mintUncachedInstallationToken(
  row: ConnectionRow,
  env: Env,
  installationId: number,
  request: { repositories: string[]; permissions: Record<string, "read"> },
): Promise<string> {
  const { data } = await buildAppForConnection(row, env).octokit.request(
    "POST /app/installations/{installation_id}/access_tokens",
    { installation_id: installationId, ...request },
  )
  return data.token
}

/**
 * Whether the connection's installation can read the repository. GitHub
 * decides this, not the stored account name: the check mints a new
 * repository-scoped read token. GitHub finds the token's repository by name
 * in the installation's account, so the check also reads the repository of
 * the URL with that token and compares the ids. A fork in the installation's
 * account has the same name but another id. A renamed owner redirects to the
 * same id. The GitHub calls do not retry, so an outage does not hold the
 * caller. An error of GitHub throws.
 *
 * `unknown` means that GitHub cannot decide it:
 * - The repository name is not `owner/name`.
 * - The connection has no installation or no App credentials.
 * - GitHub's mint answer has no repository ids.
 */
export async function readRepoCoverage(
  orgId: string,
  env: Env,
  input: { githubConnectionId: string; repoFullName: string },
): Promise<"covers" | "foreign" | "unknown"> {
  const [owner, repo, ...rest] = input.repoFullName.split("/")
  if (!owner || !repo || rest.length > 0) return "unknown"
  const row = await loadGithubConnectionRow(orgId, input.githubConnectionId)
  const installationId = row && githubConnectionToShape(row).installationId
  if (!row || installationId == null) return "unknown"
  let app: App
  try {
    app = buildAppForConnection(row, env)
    // The credentials can also fail to sign: GitHub is not asked yet.
    await app.octokit.auth({ type: "app" })
  } catch {
    return "unknown"
  }
  const request = repoReadCloneTokenRequest(input.repoFullName)
  // A new token, not the cache: a cached token can outlive its access.
  const { data: minted } = await app.octokit.request(
    "POST /app/installations/{installation_id}/access_tokens",
    {
      installation_id: installationId,
      repositories: request.repositoryNames,
      permissions: request.permissions,
      request: { retries: 0 },
    },
  )
  const repositoryIds = minted.repositories?.map((r) => r.id)
  if (!repositoryIds) return "unknown"
  const { data } = await new Octokit({
    auth: minted.token,
    request: { retries: 0 },
  }).rest.repos.get({ owner, repo })
  return repositoryIds.includes(data.id) ? "covers" : "foreign"
}

/**
 * {@link readRepoCoverage} for a caller that changes a binding. `unknown`
 * means that the caller must not change it: also when GitHub answers with an
 * error other than 422 or 404, or does not answer (429, 5xx, network).
 */
export async function resolveRepoReadCoverage(
  orgId: string,
  env: Env,
  input: { githubConnectionId: string; repoFullName: string },
): Promise<"covers" | "foreign" | "unknown"> {
  try {
    return await readRepoCoverage(orgId, env, input)
  } catch (error) {
    // 422: the installation has no repository of that name. 404: the
    // installation or the repository is not visible to it.
    if (
      error instanceof RequestError &&
      (error.status === 422 || error.status === 404)
    )
      return "foreign"
    log.warn({
      step: "github.repo_read_coverage",
      message: "GitHub did not confirm repository read access",
      connectionId: input.githubConnectionId,
      status: error instanceof RequestError ? error.status : null,
      error: error instanceof Error ? error.name : String(error),
    })
    return "unknown"
  }
}

/**
 * GitHub's confirmation of a rename (CTX-1752): the current `owner/name` of
 * the repository `repositoryId`, and each old name of `from` that GitHub
 * redirects to that repository. Null when the installation of the connection
 * cannot read the repository, or when GitHub does not redirect the first
 * name of `from` (the old name of the webhook) to it. A webhook signature
 * proves only that the payload came from a holder of the webhook secret, so
 * a rename changes a source file only after this check, and only for a
 * confirmed old name: a name that a later repository reuses is not one.
 *
 * The check mints a new read token for the repository id, reads the
 * repository by its id, and reads each old name with the token. The current
 * name, not the name in the payload, is the result, so a late webhook of an
 * earlier rename goes to the current name too. A 404 or a 422 of the token
 * or of the repository gives null; of another old name, it drops that name.
 * Another error throws, so that the webhook answers 5xx and GitHub delivers
 * it again.
 */
export async function confirmGithubRepositoryRename(
  orgId: string,
  env: Env,
  input: {
    githubConnectionId: string
    repositoryId: number
    from: readonly [string, ...string[]]
  },
): Promise<{ current: string; from: string[] } | null> {
  const installation = await getGithubInstallationByConnectionId(
    orgId,
    input.githubConnectionId,
  )
  const row = await loadGithubConnectionRow(orgId, input.githubConnectionId)
  if (!installation || installation.installationId == null || !row) return null
  try {
    // A new token, not the cache: a cached token can outlive its access.
    const { data: minted } = await buildAppForConnection(
      row,
      env,
    ).octokit.request(
      "POST /app/installations/{installation_id}/access_tokens",
      {
        installation_id: installation.installationId,
        repository_ids: [input.repositoryId],
        permissions: { metadata: "read" },
        request: { retries: 0 },
      },
    )
    if (!minted.repositories?.some((r) => r.id === input.repositoryId))
      return null
    const octokit = new Octokit({
      auth: minted.token,
      request: { retries: 0 },
    })
    const current = z.object({ id: z.number(), full_name: z.string() }).parse(
      (
        await octokit.request("GET /repositories/{repository_id}", {
          repository_id: input.repositoryId,
        })
      ).data,
    )
    if (current.id !== input.repositoryId) return null
    const confirmed: string[] = []
    for (const name of input.from) {
      const [owner, repo, ...rest] = name.split("/")
      if (!owner || !repo || rest.length) continue
      const old = await octokit.rest.repos.get({ owner, repo }).then(
        ({ data }) => data,
        (error: unknown) => {
          if (
            error instanceof RequestError &&
            (error.status === 422 || error.status === 404)
          )
            return null
          throw error
        },
      )
      if (old?.id === input.repositoryId) confirmed.push(name)
    }
    return confirmed[0] === input.from[0]
      ? { current: current.full_name, from: confirmed }
      : null
  } catch (error) {
    if (
      error instanceof RequestError &&
      (error.status === 422 || error.status === 404)
    )
      return null
    throw error
  }
}

/** Broker-only workspace read scope; never reuse the App's default permissions. */
export async function getWorkspaceGithubReadToken(
  orgId: string,
  env: Env,
  input: { githubConnectionId: string; repoFullNames: string[] },
): Promise<string | undefined> {
  const installation = await getGithubInstallationByConnectionId(
    orgId,
    input.githubConnectionId,
  )
  if (!installation?.installationId || !installation.accountSlug)
    return undefined
  const owner = installation.accountSlug.toLowerCase()
  const names = [
    ...new Set(
      input.repoFullNames.flatMap((fullName) => {
        const parts = fullName.split("/")
        const name = parts[1]
        return parts.length === 2 &&
          parts[0]?.toLowerCase() === owner &&
          name &&
          /^[A-Za-z0-9_.-]+$/.test(name) &&
          name !== "." &&
          name !== ".."
          ? [name]
          : []
      }),
    ),
  ].sort()
  if (names.length === 0) return undefined
  if (names.length > 500)
    throw new Error("Workspace GitHub read scope exceeds 500 repositories")
  const row = await loadGithubConnectionRow(orgId, input.githubConnectionId)
  if (!row) return undefined
  // Issues is optional for the App. GitHub refuses a token that asks for a
  // permission that the installation does not have, so ask for Issues only
  // when the installation has it.
  const { issues } = await grantedInstallationPermissions(
    row,
    env,
    installation.installationId,
  )
  // Uncached: the caller records the token and revokes it when the run ends.
  return mintUncachedInstallationToken(row, env, installation.installationId, {
    repositories: names,
    permissions: {
      contents: "read",
      ...(issues === "read" || issues === "write"
        ? { issues: "read" as const }
        : {}),
      pull_requests: "read",
      metadata: "read",
    },
  })
}

/** Legacy repository ingestion still resolves by repository ID, never by installation alone. */
export async function getRepositoryReadCloneToken(
  orgId: string,
  env: Env,
  input: { repositoryId: string; githubConnectionId?: string | null },
): Promise<string | undefined> {
  const repository = await withOrgDbContext(orgId, () =>
    getOrgDb().query.repositories.findFirst({
      where: { id: { eq: input.repositoryId }, orgId: { eq: orgId } },
    }),
  )
  if (!repository) throw new Error("Repository not found for read credential")
  if (
    input.githubConnectionId !== undefined &&
    input.githubConnectionId !== repository.githubConnectionId
  )
    throw new Error("Repository connection changed before credential issuance")
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(repository.gitUrl)
  if (!repoFullName || !repository.githubConnectionId) return undefined
  return getRepoReadCloneToken(orgId, env, {
    githubConnectionId: repository.githubConnectionId,
    repoFullName,
  })
}

/** Called by the admitted Git write broker, never by a sandbox or read path. */
export async function getRepoWriteCloneToken(
  orgId: string,
  env: Env,
  input: { githubConnectionId: string; repoFullName: string },
): Promise<string | undefined> {
  const installation = await getGithubInstallationByConnectionId(
    orgId,
    input.githubConnectionId,
  )
  if (!installation || installation.installationId == null) return undefined
  const row = await loadGithubConnectionRow(orgId, input.githubConnectionId)
  if (!row) return undefined
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(installation.installationId)
  const request = repoReadCloneTokenRequest(input.repoFullName)
  const { token } = (await octokit.auth({
    type: "installation",
    repositoryNames: request.repositoryNames,
    permissions: { contents: "write", metadata: "read" },
  })) as { token: string }
  return token
}

function mapRepoItems(
  batch: Array<{
    id: number
    full_name: string
    owner?: { login?: string } | null
    name: string
    html_url?: string | null
    clone_url?: string | null
    ssh_url?: string | null
    default_branch?: string | null
    created_at?: string | null
    pushed_at?: string | null
  }>,
): GitHubRepoItem[] {
  return batch.map((repo) => ({
    id: repo.id,
    full_name: repo.full_name ?? `${repo.owner?.login}/${repo.name}`,
    html_url: repo.html_url ?? "",
    clone_url: repo.clone_url ?? repo.ssh_url ?? "",
    name: repo.name ?? "",
    default_branch: repo.default_branch ?? "main",
    created_at: repo.created_at ?? null,
    pushed_at: repo.pushed_at ?? null,
  }))
}

export async function listReposForInstallation(
  orgId: string,
  connectionId: string,
  env: Env,
  page = 1,
  perPage = 30,
): Promise<{
  repositories: GitHubRepoItem[]
  repositorySelection: string
  manageUrl: string | null
  hasMore: boolean
}> {
  const row = await loadGithubConnectionRow(orgId, connectionId)
  if (!row) {
    return {
      repositories: [],
      repositorySelection: "unavailable",
      manageUrl: null,
      hasMore: false,
    }
  }
  const inst = githubConnectionToShape(row)
  if (inst.installationId == null) {
    return {
      repositories: [],
      repositorySelection: "unavailable",
      manageUrl: null,
      hasMore: false,
    }
  }
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(inst.installationId)
  const [{ data }, { data: installation }] = await Promise.all([
    octokit.rest.apps.listReposAccessibleToInstallation({
      per_page: perPage,
      page,
    }),
    octokit.rest.apps.getInstallation({
      installation_id: inst.installationId,
    }),
  ])
  const repositories = mapRepoItems(data.repositories ?? [])
  return {
    repositories,
    repositorySelection: data.repository_selection ?? "selected",
    manageUrl: installation.html_url ?? null,
    hasMore: repositories.length === perPage,
  }
}

export async function searchReposForInstallation(
  orgId: string,
  connectionId: string,
  env: Env,
  query: string,
  page = 1,
  perPage = 30,
): Promise<{
  repositories: GitHubRepoItem[]
  repositorySelection: string
  manageUrl: string | null
  hasMore: boolean
  totalCount: number
}> {
  const row = await loadGithubConnectionRow(orgId, connectionId)
  if (!row) {
    return {
      repositories: [],
      repositorySelection: "unavailable",
      manageUrl: null,
      hasMore: false,
      totalCount: 0,
    }
  }
  const inst = githubConnectionToShape(row)
  if (inst.installationId == null) {
    return {
      repositories: [],
      repositorySelection: "unavailable",
      manageUrl: null,
      hasMore: false,
      totalCount: 0,
    }
  }
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(inst.installationId)

  const { data: installation } = await octokit.rest.apps.getInstallation({
    installation_id: inst.installationId,
  })

  let searchQuery = query

  const account = installation.account
  const accountSlug = accountSlugFromGithubInstallationAccount(account)
  if (accountSlug) {
    if (account && "login" in account && account.login) {
      searchQuery = `${query} user:${account.login}`
    } else {
      searchQuery = `${query} org:${accountSlug}`
    }
  }

  const { data } = await octokit.rest.search.repos({
    q: searchQuery,
    per_page: perPage,
    page,
    sort: "updated",
    order: "desc",
  })

  const repositories = mapRepoItems(data.items ?? [])
  return {
    repositories,
    repositorySelection: installation.repository_selection ?? "selected",
    manageUrl: installation.html_url ?? null,
    hasMore:
      data.items?.length === perPage && page * perPage < data.total_count,
    totalCount: data.total_count,
  }
}

export async function listAllReposForInstallation(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GitHubRepoItem[]> {
  const row = await loadGithubConnectionRow(orgId, connectionId)
  if (!row) return []
  const inst = githubConnectionToShape(row)
  if (inst.installationId == null) return []
  const app = buildAppForConnection(row, env)
  const octokit = await app.getInstallationOctokit(inst.installationId)
  const repos: GitHubRepoItem[] = []
  let page = 1
  const perPage = 100
  while (true) {
    const { data } = await octokit.rest.apps.listReposAccessibleToInstallation({
      per_page: perPage,
      page,
    })
    const batch = data.repositories
    if (!batch?.length) break
    repos.push(...mapRepoItems(batch))
    if (batch.length < perPage) break
    page += 1
  }
  return repos
}
