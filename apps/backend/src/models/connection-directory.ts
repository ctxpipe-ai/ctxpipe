import { arrayContains, eq } from "drizzle-orm"

import {
  afterOrgDbCommit,
  getOrgDb,
  getSystemDb,
  withOrgDbContext,
} from "../db/client.js"
import {
  type ConnectionType,
  connectionDirectory,
  connections,
} from "../db/schema/connections.js"
import { recordOrgMilestone } from "../domain/crm-intake.js"
import { microsoftConnectionConfigStoredSchema } from "../lib/connection-config.js"
import type { ConnectionRow } from "./connection-rows.js"
import { storedConnectionStatus } from "./connection-status.js"

type ConnectionDirectoryRow = typeof connectionDirectory.$inferSelect

function nonemptyText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** How a bot request names a team: its tenant, and the id of the team there. */
export const microsoftTeamKey = (tenantId: string, threadId: string) =>
  `${tenantId.toLowerCase()}/${threadId}`

function microsoftTeamKeysOf(config: Record<string, unknown>): string[] | null {
  const parsed = microsoftConnectionConfigStoredSchema.safeParse(config)
  if (!parsed.success || !parsed.data.teams?.length) return null
  const { tenantId, teams } = parsed.data
  return teams.map((team) => microsoftTeamKey(tenantId, team.threadId))
}

export function directoryValuesFromConnection(row: {
  id: string
  orgId: string
  type: ConnectionType
  config: Record<string, unknown>
}): typeof connectionDirectory.$inferInsert {
  const config = row.config
  return {
    connectionId: row.id,
    orgId: row.orgId,
    type: row.type,
    githubInstallationId:
      row.type === "github" ? nonemptyText(config.installationId) : null,
    slackTeamId: row.type === "slack" ? nonemptyText(config.teamId) : null,
    linearWorkspaceId:
      row.type === "linear" ? nonemptyText(config.workspaceId) : null,
    notionWorkspaceId:
      row.type === "notion" ? nonemptyText(config.workspaceId) : null,
    notionBotId: row.type === "notion" ? nonemptyText(config.botId) : null,
    forgeCloudId: row.type === "forge" ? nonemptyText(config.cloudId) : null,
    forgeInstallationId:
      row.type === "forge" ? nonemptyText(config.installationId) : null,
    microsoftTeamKeys:
      row.type === "teams" ? microsoftTeamKeysOf(config) : null,
    updatedAt: new Date(),
  }
}

/**
 * UnRLS'd webhook bootstrap. Do not store secrets here. Each connection of
 * each provider comes here when it is made and when its install completes, so
 * this also records the `source-connected` milestone of the organization's
 * owners for the CRM (CTX-1991): only for a connected row, not for a draft or
 * a placeholder, and only after the org transaction commits (an OAuth
 * callback calls this inside its own transaction).
 */
export async function upsertConnectionDirectory(
  row: ConnectionRow,
): Promise<void> {
  await withOrgDbContext(row.orgId, async (db) => {
    // The caller may hold a pre-refresh row. Project the current identity under
    // the same short transaction as the directory update.
    const [current] = await db
      .select()
      .from(connections)
      .where(eq(connections.id, row.id))
      .for("update")
    if (!current) return
    const values = directoryValuesFromConnection(current)
    await db
      .insert(connectionDirectory)
      .values(values)
      .onConflictDoUpdate({
        target: connectionDirectory.connectionId,
        set: {
          orgId: values.orgId,
          type: values.type,
          githubInstallationId: values.githubInstallationId,
          slackTeamId: values.slackTeamId,
          linearWorkspaceId: values.linearWorkspaceId,
          notionWorkspaceId: values.notionWorkspaceId,
          notionBotId: values.notionBotId,
          forgeCloudId: values.forgeCloudId,
          forgeInstallationId: values.forgeInstallationId,
          microsoftTeamKeys: values.microsoftTeamKeys,
          updatedAt: values.updatedAt,
        },
      })
    if (storedConnectionStatus(current.type, current.config) === "connected")
      await afterOrgDbCommit(() =>
        recordOrgMilestone(row.orgId, "source-connected"),
      )
  })
}

export async function deleteConnectionDirectory(
  connectionId: string,
): Promise<void> {
  await getSystemDb()
    .delete(connectionDirectory)
    .where(eq(connectionDirectory.connectionId, connectionId))
}

export async function getConnectionDirectoryByConnectionId(
  connectionId: string,
): Promise<ConnectionDirectoryRow | undefined> {
  const [row] = await getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.connectionId, connectionId))
    .limit(1)
  return row
}

export async function listConnectionDirectoryByGithubInstallationId(
  githubInstallationId: number,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(
      eq(
        connectionDirectory.githubInstallationId,
        String(githubInstallationId),
      ),
    )
}

export async function listConnectionDirectoryBySlackTeamId(
  teamId: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.slackTeamId, teamId))
}

export async function listConnectionDirectoryByLinearWorkspaceId(
  workspaceId: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.linearWorkspaceId, workspaceId))
}

export async function listConnectionDirectoryByNotionWorkspaceId(
  workspaceId: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.notionWorkspaceId, workspaceId))
}

export async function listConnectionDirectoryByNotionBotId(
  botId: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.notionBotId, botId))
}

export async function listConnectionDirectoryByForgeInstallationId(
  installationId: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.forgeInstallationId, installationId))
}

export async function listConnectionDirectoryByMicrosoftTeam(
  teamKey: string,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(arrayContains(connectionDirectory.microsoftTeamKeys, [teamKey]))
}

export async function listConnectionDirectoryByType(
  type: ConnectionType,
): Promise<ConnectionDirectoryRow[]> {
  return getSystemDb()
    .select()
    .from(connectionDirectory)
    .where(eq(connectionDirectory.type, type))
}

/** Load a tenant `connections` row after directory bootstrap. */
export async function loadConnectionViaDirectory(
  connectionId: string,
): Promise<ConnectionRow | undefined> {
  const dir = await getConnectionDirectoryByConnectionId(connectionId)
  if (!dir) return undefined
  return withOrgDbContext(dir.orgId, async () => {
    const [row] = await getOrgDb()
      .select()
      .from(connections)
      .where(eq(connections.id, connectionId))
      .limit(1)
    return row
  })
}
