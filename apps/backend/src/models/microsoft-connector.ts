import { and, arrayContains, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { type Db, withOrgDbContext } from "../db/client.js"
import {
  type ConnectionType,
  connectionDirectory,
  connections,
} from "../db/schema/connections.js"
import {
  type AzureDevOpsCheckpoint,
  type BoundTeam,
  type MicrosoftConnectionConfigStored,
  microsoftConnectionConfigStoredSchema,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { generateObjectId } from "../lib/id.js"
import {
  deleteConnectionDirectory,
  microsoftTeamKey,
  upsertConnectionDirectory,
} from "./connection-directory.js"
import type { ConnectionRow } from "./connection-rows.js"
import {
  type ConnectionTokens,
  refreshConnectionTokens,
} from "./connection-token-refresh.js"

/** The connectors that sign in with Microsoft Entra ID (ADR-089). */
export type MicrosoftConnectionType = Extract<
  ConnectionType,
  "azure-devops" | "teams"
>

/** A connection with its tokens decrypted. Never return it from a route. */
export type MicrosoftConnection = Omit<
  MicrosoftConnectionConfigStored,
  "accessTokenEnc" | "refreshTokenEnc"
> & {
  id: string
  orgId: string
  type: MicrosoftConnectionType
  accessToken: string
  refreshToken: string
}

type ConnectionKey = {
  type: MicrosoftConnectionType
  orgId: string
  connectionId: string
}

const parseConfig = (row: { config: unknown }) =>
  microsoftConnectionConfigStoredSchema.parse(row.config)

const readTokens = (row: { config: unknown }, env: Env) => {
  const { accessTokenEnc, refreshTokenEnc, accessTokenExpiresAt } =
    parseConfig(row)
  return {
    accessToken: decryptConnectionSecret(accessTokenEnc, env),
    refreshToken: decryptConnectionSecret(refreshTokenEnc, env),
    accessTokenExpiresAt,
  }
}

const encryptedTokens = (
  tokens: { accessToken: string; refreshToken: string },
  env: Env,
) => ({
  accessTokenEnc: encryptConnectionSecret(tokens.accessToken, env),
  refreshTokenEnc: encryptConnectionSecret(tokens.refreshToken, env),
})

const rowWhere = ({ type, orgId, connectionId }: ConnectionKey) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, type),
  )

const readRow = async (
  db: Db,
  key: ConnectionKey,
): Promise<ConnectionRow | undefined> =>
  (await db.select().from(connections).where(rowWhere(key)).limit(1))[0]

export async function getMicrosoftConnection(
  key: ConnectionKey,
  env: Env,
): Promise<MicrosoftConnection | undefined> {
  const row = await withOrgDbContext(key.orgId, (db) => readRow(db, key))
  if (!row) return undefined
  const {
    accessTokenEnc: _accessTokenEnc,
    refreshTokenEnc: _refreshTokenEnc,
    ...config
  } = parseConfig(row)
  return {
    ...config,
    ...readTokens(row, env),
    id: row.id,
    orgId: row.orgId,
    type: key.type,
  }
}

/** The config of a connection, without a decrypt of its tokens. */
export async function getMicrosoftConnectionConfig(
  key: ConnectionKey,
): Promise<MicrosoftConnectionConfigStored | undefined> {
  const row = await withOrgDbContext(key.orgId, (db) => readRow(db, key))
  return row && parseConfig(row)
}

/**
 * Save a Microsoft account that a person just connected. The same account in
 * the same organization keeps its row, so its sources stay valid.
 * `connectionId` names the row of a reconnect: another person of the same
 * tenant can do it, but an account of another tenant is refused.
 */
export async function saveMicrosoftConnection(input: {
  type: MicrosoftConnectionType
  orgId: string
  env: Env
  connectionId?: string
  account: { tenantId: string; accountId: string; name: string }
  tokens: {
    accessToken: string
    refreshToken: string
    accessTokenExpiresAt: string
  }
}): Promise<
  | { ok: true; connectionId: string; isNew: boolean }
  | { ok: false; reason: "removed" | "other_tenant" }
> {
  const { type, orgId, connectionId } = input
  const { tenantId, accountId, name } = input.account
  const patch: MicrosoftConnectionConfigStored = {
    tenantId,
    accountId,
    accountName: name,
    ...encryptedTokens(input.tokens, input.env),
    accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
    status: "installed",
  }
  const saved = await withOrgDbContext(orgId, async (db) => {
    // Two callbacks for one account at the same time make one row.
    await db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${type}:${orgId}:${tenantId}:${accountId}`}, 0))`,
    )
    const [current] = await db
      .select()
      .from(connections)
      .where(
        connectionId
          ? rowWhere({ type, orgId, connectionId })
          : and(
              eq(connections.orgId, orgId),
              eq(connections.type, type),
              sql`${connections.config}->>'tenantId' = ${tenantId}`,
              sql`${connections.config}->>'accountId' = ${accountId}`,
            ),
      )
      .limit(1)
      .for("update")
    if (!current) {
      if (connectionId) return "removed" as const
      const [row] = await db
        .insert(connections)
        .values({ id: generateObjectId("con"), orgId, type, config: patch })
        .returning()
      return { row, isNew: true }
    }
    if (parseConfig(current).tenantId !== tenantId)
      return "other_tenant" as const
    const [row] = await db
      .update(connections)
      .set({
        config: sql`(${connections.config} - 'checkpoints') || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(rowWhere({ type, orgId, connectionId: current.id }))
      .returning()
    return { row, isNew: false }
  })
  if (typeof saved === "string") return { ok: false, reason: saved }
  if (!saved.row) throw new Error("Failed to save the Microsoft connection")
  await upsertConnectionDirectory(saved.row)
  return { ok: true, connectionId: saved.row.id, isNew: saved.isNew }
}

/** Refresh the tokens that `connection` holds, and save the new ones. */
export function refreshMicrosoftConnectionTokens(input: {
  label: string
  connection: MicrosoftConnection
  env: Env
  refresh: Parameters<typeof refreshConnectionTokens>[0]["refresh"]
}): Promise<ConnectionTokens> {
  const { connection, env } = input
  // A copy: a call at the same time can put new tokens in `connection`.
  const { accessToken, refreshToken } = connection
  return refreshConnectionTokens({
    type: connection.type,
    label: input.label,
    orgId: connection.orgId,
    connectionId: connection.id,
    expected: { accessToken, refreshToken },
    readTokens: (row) => readTokens(row, env),
    withTokens: (row, tokens) => ({
      ...parseConfig(row),
      ...encryptedTokens(
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? refreshToken,
        },
        env,
      ),
      accessTokenExpiresAt:
        tokens.accessTokenExpiresAt ?? new Date().toISOString(),
      status: "installed",
    }),
    refresh: input.refresh,
  })
}

/**
 * Mark the connection revoked after Microsoft refused its refresh token. A
 * row with another refresh token has a reconnect after this read, and stays
 * as it is.
 */
export async function markMicrosoftConnectionRevoked(
  connection: MicrosoftConnection,
  env: Env,
): Promise<void> {
  const { type, orgId, id } = connection
  const where = rowWhere({ type, orgId, connectionId: id })
  await withOrgDbContext(orgId, async (db) => {
    const [row] = await db
      .select()
      .from(connections)
      .where(where)
      .for("update")
      .limit(1)
    if (!row || readTokens(row, env).refreshToken !== connection.refreshToken)
      return
    await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(where)
  })
}

/**
 * Save where the last sync of each Azure DevOps project ended. A connection
 * that changed its person during the sync keeps none: that person can see
 * other work items.
 */
export async function saveAzureDevOpsCheckpoints(
  connection: MicrosoftConnection,
  checkpoints: Record<string, AzureDevOpsCheckpoint>,
): Promise<void> {
  const { type, orgId, id } = connection
  await withOrgDbContext(orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{checkpoints}', ${JSON.stringify(checkpoints)}::jsonb)`,
      })
      .where(
        and(
          rowWhere({ type, orgId, connectionId: id }),
          sql`${connections.config}->>'accountId' = ${connection.accountId}`,
        ),
      ),
  )
}

/**
 * Bind a team of Microsoft Teams to the organization of a connection
 * (ADR-091). The caller proved that the connected person owns the team. A team
 * has one connection in all organizations: it is free again only when that
 * connection is removed.
 */
export async function bindMicrosoftTeam(
  key: Omit<ConnectionKey, "type">,
  team: BoundTeam,
  /** The person whose ownership the caller proved. */
  account: { tenantId: string; accountId: string },
): Promise<"bound" | "taken" | "changed"> {
  const result = await tryBindMicrosoftTeam(key, team, account)
  if (typeof result === "string") return result
  const { holder } = result
  if (await getMicrosoftConnectionConfig({ type: "teams", ...holder }))
    return "taken"
  // The deletion of an organization removes its connections, and leaves their
  // directory rows until the next migrate. Such a row holds no team.
  await deleteConnectionDirectory(holder.connectionId)
  const again = await tryBindMicrosoftTeam(key, team, account)
  return typeof again === "string" ? again : "taken"
}

/** Binds the team, or names the other connection that has it. */
async function tryBindMicrosoftTeam(
  key: Omit<ConnectionKey, "type">,
  team: BoundTeam,
  { tenantId, accountId }: { tenantId: string; accountId: string },
): Promise<"bound" | "changed" | { holder: Omit<ConnectionKey, "type"> }> {
  const teamKey = microsoftTeamKey(tenantId, team.threadId)
  return withOrgDbContext(key.orgId, async (db) => {
    // Two organizations can bind one team at the same time.
    await db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`teams:${teamKey}`}, 0))`,
    )
    const [holder] = await db
      .select({
        orgId: connectionDirectory.orgId,
        connectionId: connectionDirectory.connectionId,
      })
      .from(connectionDirectory)
      .where(arrayContains(connectionDirectory.microsoftTeamKeys, [teamKey]))
      .limit(1)
    if (holder)
      return holder.connectionId === key.connectionId ? "bound" : { holder }
    const where = rowWhere({ type: "teams", ...key })
    const [row] = await db
      .select()
      .from(connections)
      .where(where)
      .limit(1)
      .for("update")
    const config = row && parseConfig(row)
    // Another person connected during the proof, or the row is gone.
    if (config?.tenantId !== tenantId || config.accountId !== accountId)
      return "changed"
    const teams = [
      ...(config.teams ?? []).filter(({ id }) => id !== team.id),
      team,
    ]
    const [bound] = await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{teams}', ${JSON.stringify(teams)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(where)
      .returning()
    if (!bound) return "changed"
    // In this transaction, so that the lock also covers the directory.
    await upsertConnectionDirectory(bound)
    return "bound"
  })
}

export async function deleteMicrosoftConnection(
  key: ConnectionKey,
): Promise<boolean> {
  const deleted = await withOrgDbContext(key.orgId, (db) =>
    db
      .delete(connections)
      .where(rowWhere(key))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(key.connectionId)
  return deleted.length > 0
}
