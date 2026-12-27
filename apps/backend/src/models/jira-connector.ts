import { and, desc, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { accounts, members } from "../db/schema/auth.js"
import { CONNECTION_TYPE_JIRA, connections } from "../db/schema/connections.js"
import {
  type JiraConnectionConfigStored,
  jiraConnectionConfigStoredSchema,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { generateObjectId } from "../lib/id.js"
import {
  deleteConnectionDirectory,
  listConnectionDirectoryByForgeCloudId,
  listConnectionDirectoryByForgeInstallationId,
  loadConnectionViaDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"
import type { ConnectionRow } from "./connection-rows.js"

/** A Jira connection. Its secrets stay encrypted (`…Enc`). */
export type JiraConnection = JiraConnectionConfigStored & {
  id: string
  orgId: string
  updatedAt: Date
}

function toConnection(row: ConnectionRow): JiraConnection {
  return {
    ...jiraConnectionConfigStoredSchema.parse(row.config),
    id: row.id,
    orgId: row.orgId,
    updatedAt: row.updatedAt,
  }
}

const jiraRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_JIRA),
  )

const configText = (key: keyof JiraConnectionConfigStored) =>
  sql`${connections.config}->>${key}`

export async function getJiraConnection(
  orgId: string,
  connectionId: string,
): Promise<JiraConnection | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select()
      .from(connections)
      .where(jiraRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? toConnection(row) : undefined
}

/** The connection of a Forge install, by the signed installation id. */
export async function getJiraConnectionByInstallationId(
  installationId: string,
): Promise<JiraConnection | undefined> {
  for (const entry of await listConnectionDirectoryByForgeInstallationId(
    installationId,
  )) {
    const row = await loadConnectionViaDirectory(entry.connectionId)
    if (row?.type === CONNECTION_TYPE_JIRA) return toConnection(row)
  }
  return undefined
}

async function updateJiraRow(
  orgId: string,
  connectionId: string,
  patch: Partial<JiraConnectionConfigStored>,
  where?: ReturnType<typeof and>,
): Promise<ConnectionRow | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(and(jiraRowWhere(orgId, connectionId), where))
      .returning(),
  )
  return row
}

/**
 * Change some keys of the stored config in one statement, so that a parallel
 * change of other keys stays. `where` limits the row that can change. The
 * installation and the site change only in `installJiraConnection`, which also
 * writes the connection directory.
 */
export async function patchJiraConnection(
  orgId: string,
  connectionId: string,
  patch: Partial<
    Omit<JiraConnectionConfigStored, "installationId" | "cloudId">
  >,
  where?: ReturnType<typeof and>,
): Promise<JiraConnection | undefined> {
  const row = await updateJiraRow(orgId, connectionId, patch, where)
  return row && toConnection(row)
}

const isPendingOf = (userId: string) =>
  and(
    eq(connections.type, CONNECTION_TYPE_JIRA),
    sql`${configText("status")} = 'pending'`,
    sql`${configText("installedByUserId")} = ${userId}`,
  )

/**
 * The organizations in which the person is an owner or an admin now. Only they
 * can set up a connection, so an install of a person who lost the role binds
 * nothing.
 */
async function managedOrganizationsOf(userId: string): Promise<string[]> {
  const rows = await getSystemDb()
    .select({ orgId: members.organizationId })
    .from(members)
    .where(
      and(
        eq(members.userId, userId),
        sql`string_to_array(${members.role}, ',') && array['owner', 'admin']`,
      ),
    )
  return rows.map((row) => row.orgId)
}

/**
 * True when the user has a pending Jira setup in another organization. The
 * install event names only the Atlassian account, so with two pending setups
 * it could bind the wrong organization.
 */
export async function hasPendingJiraSetupElsewhere(input: {
  userId: string
  orgId: string
}): Promise<boolean> {
  for (const orgId of await managedOrganizationsOf(input.userId)) {
    if (orgId === input.orgId) continue
    const rows = await withOrgDbContext(orgId, (db) =>
      db
        .select({ id: connections.id })
        .from(connections)
        .where(and(eq(connections.orgId, orgId), isPendingOf(input.userId)))
        .limit(1),
    )
    if (rows.length) return true
  }
  return false
}

/** The pending setup of the user in this organization, made when it is new. */
export async function openJiraSetup(input: {
  orgId: string
  userId: string
}): Promise<JiraConnection> {
  const [existing] = await withOrgDbContext(input.orgId, (db) =>
    db
      .select()
      .from(connections)
      .where(and(eq(connections.orgId, input.orgId), isPendingOf(input.userId)))
      .orderBy(desc(connections.updatedAt))
      .limit(1),
  )
  if (existing) return toConnection(existing)
  const [created] = await withOrgDbContext(input.orgId, (db) =>
    db
      .insert(connections)
      .values({
        id: generateObjectId("con"),
        orgId: input.orgId,
        type: CONNECTION_TYPE_JIRA,
        config: {
          status: "pending",
          provisionStatus: "idle",
          installedByUserId: input.userId,
        } satisfies JiraConnectionConfigStored,
      })
      .returning(),
  )
  if (!created) throw new Error("Failed to save the Jira setup")
  await upsertConnectionDirectory(created)
  return toConnection(created)
}

/**
 * The user opens the install for this connection: a setup, also one that
 * another admin started, or a reconnect. The install event names only the
 * person who installs, so that person takes the connection over.
 */
export function openJiraInstall(input: {
  orgId: string
  userId: string
  connectionId: string
}): Promise<JiraConnection | undefined> {
  return patchJiraConnection(input.orgId, input.connectionId, {
    installedByUserId: input.userId,
    installOpenedAt: new Date().toISOString(),
  })
}

/**
 * Cancel a setup: delete the draft when nothing is saved on it. Gives false
 * for a draft with progress, which stays.
 */
export async function cancelJiraSetup(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const outcome = await withOrgDbContext(orgId, async (db) => {
    const [row] = await db
      .select()
      .from(connections)
      .where(jiraRowWhere(orgId, connectionId))
      .for("update")
      .limit(1)
    if (!row) return "gone"
    const config = jiraConnectionConfigStoredSchema.parse(row.config)
    if (
      config.status !== "pending" ||
      config.installOpenedAt ||
      config.atlassianOAuthClientId ||
      config.siteHost
    )
      return "kept"
    await db.delete(connections).where(jiraRowWhere(orgId, connectionId))
    return "deleted"
  })
  if (outcome === "deleted") await deleteConnectionDirectory(connectionId)
  return outcome !== "kept"
}

export async function deleteJiraConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(jiraRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The connections that an install event with no known installation can bind,
 * the best one first. Only rows of the person who installed the app count.
 * The signed app id decides first: `isTrustedApp` refuses a row of another
 * app. Then the last install that the person opened in ctxpipe decides, for a
 * new setup and for a reconnect of the same site. Without that time, a pending
 * setup comes before a connection of the site. When the last install that the
 * person opened is a reconnect of another site, nothing binds: the person chose
 * the wrong site, and an older setup can be in another organization.
 */
export async function listJiraInstallCandidates(input: {
  installerAccountId: string
  cloudId: string
  isTrustedApp: (connection: JiraConnection) => boolean
}): Promise<JiraConnection[]> {
  const users = await getSystemDb()
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(
      and(
        eq(accounts.providerId, "atlassian"),
        eq(accounts.accountId, input.installerAccountId),
      ),
    )
  const found: JiraConnection[] = []
  for (const { userId } of users)
    for (const orgId of await managedOrganizationsOf(userId)) {
      const rows = await withOrgDbContext(orgId, (db) =>
        db
          .select()
          .from(connections)
          .where(
            and(
              eq(connections.orgId, orgId),
              eq(connections.type, CONNECTION_TYPE_JIRA),
              sql`${configText("installedByUserId")} = ${userId}`,
            ),
          ),
      )
      found.push(...rows.map(toConnection))
    }
  // A setup that names the app is a better match than one that trusts it.
  const rank = (connection: JiraConnection) =>
    connection.status === "pending" && connection.appId ? 0 : 1
  const opened = (connection: JiraConnection) =>
    connection.installOpenedAt ?? ""
  const pending = (connection: JiraConnection) =>
    connection.status === "pending" ? 0 : 1
  const trusted = found.filter(input.isTrustedApp)
  const canBind = (connection: JiraConnection) =>
    connection.status === "pending" || connection.cloudId === input.cloudId
  const candidates = trusted
    .filter(canBind)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        opened(b).localeCompare(opened(a)) ||
        pending(a) - pending(b) ||
        b.updatedAt.getTime() - a.updatedAt.getTime(),
    )
  const best = candidates[0]
  const openedOtherSite = trusted.some(
    (connection) =>
      !canBind(connection) && best && opened(connection) > opened(best),
  )
  return openedOtherSite ? [] : candidates
}

/**
 * Bind a signed Forge install to a connection. A connection of another site
 * stays as it is: two installs at the same time cannot share one row. An
 * installation that another connection replaced in the meantime stays replaced.
 */
export async function installJiraConnection(input: {
  connection: JiraConnection
  env: Env
  installationId: string
  cloudId: string
  apiBaseUrl: string
  appId: string
  appSystemToken: string
}): Promise<JiraConnection | undefined> {
  const row = await updateJiraRow(
    input.connection.orgId,
    input.connection.id,
    {
      status: "installed",
      installationId: input.installationId,
      // This install ends the one that the person opened.
      installOpenedAt: null,
      replacedAt: null,
      cloudId: input.cloudId,
      apiBaseUrl: input.apiBaseUrl,
      appId: input.appId,
      appSystemTokenEnc: encryptConnectionSecret(
        input.appSystemToken,
        input.env,
      ),
    },
    and(
      sql`coalesce(${configText("cloudId")}, ${input.cloudId}) = ${input.cloudId}`,
      sql`(${configText("replacedAt")} is null or ${configText("installationId")} is distinct from ${input.installationId})`,
    ),
  )
  if (!row) return undefined
  await upsertConnectionDirectory(row)
  return toConnection(row)
}

/**
 * Mark each other connection of the same app and site as replaced. A site has
 * one installation of an app, so a new installation ends the one before it:
 * the other connection gets no event and no token any more. It must show that
 * it needs a reconnect at once, not when its last token ends. Also a
 * connection that Jira refused before is marked, because a late token of its
 * old installation must not bring it back.
 */
export async function revokeReplacedJiraConnections(
  installed: JiraConnection,
): Promise<void> {
  if (!installed.cloudId) return
  for (const entry of await listConnectionDirectoryByForgeCloudId(
    installed.cloudId,
  )) {
    if (entry.connectionId === installed.id) continue
    const row = await loadConnectionViaDirectory(entry.connectionId)
    if (row?.type !== CONNECTION_TYPE_JIRA) continue
    const other = toConnection(row)
    if (
      !other.installationId ||
      other.appId !== installed.appId ||
      other.installationId === installed.installationId
    )
      continue
    await patchJiraConnection(
      other.orgId,
      other.id,
      { status: "revoked", replacedAt: new Date().toISOString() },
      sql`${configText("installationId")} = ${other.installationId}`,
    )
  }
}

/**
 * Save the hourly token. A refused token before it is no problem any more. The
 * update applies only while the row has this installation, and no other
 * connection replaced it.
 */
export function saveJiraSystemToken(input: {
  connection: JiraConnection
  env: Env
  apiBaseUrl: string
  appSystemToken: string
}): Promise<JiraConnection | undefined> {
  return patchJiraConnection(
    input.connection.orgId,
    input.connection.id,
    {
      status: "installed",
      apiBaseUrl: input.apiBaseUrl,
      appSystemTokenEnc: encryptConnectionSecret(
        input.appSystemToken,
        input.env,
      ),
    },
    and(
      sql`${configText("installationId")} = ${input.connection.installationId}`,
      sql`${configText("replacedAt")} is null`,
    ),
  )
}

/**
 * Mark the connection revoked after Jira refused its token. The update applies
 * only while the row still has that token, so a new token from Forge wins.
 */
export async function markJiraConnectionRevoked(
  connection: JiraConnection,
): Promise<void> {
  await patchJiraConnection(
    connection.orgId,
    connection.id,
    { status: "revoked" },
    sql`${configText("appSystemTokenEnc")} = ${connection.appSystemTokenEnc}`,
  )
}

/** The API access of an installed connection, or null before the install. */
export function jiraApiAccess(
  connection: JiraConnection,
  env: Env,
): { baseUrl: string; token: string } | null {
  return connection.apiBaseUrl && connection.appSystemTokenEnc
    ? {
        baseUrl: connection.apiBaseUrl,
        token: decryptConnectionSecret(connection.appSystemTokenEnc, env),
      }
    : null
}
