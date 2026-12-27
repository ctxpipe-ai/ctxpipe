import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_CLAUDE,
  connections,
} from "../db/schema/connections.js"
import {
  type ClaudeConnectionConfigStored,
  claudeConnectionConfigStoredSchema,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { generateObjectId } from "../lib/id.js"
import {
  deleteConnectionDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"

const claudeRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_CLAUDE),
  )

/** The row, only while it still has the key that `connection` has. */
const claudeRowWithKey = (
  connection: Pick<ClaudeConnection, "orgId" | "connectionId" | "apiKeyEnc">,
) =>
  and(
    claudeRowWhere(connection.orgId, connection.connectionId),
    sql`${connections.config}->>'apiKeyEnc' = ${connection.apiKeyEnc}`,
  )

/** The stored config of a connection, with its key still encrypted. */
export async function getClaudeConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<ClaudeConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(claudeRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? claudeConnectionConfigStoredSchema.parse(row.config) : undefined
}

/** A connection with its Compliance Access Key decrypted. */
export type ClaudeConnection = ClaudeConnectionConfigStored & {
  orgId: string
  connectionId: string
  apiKey: string
}

export async function getClaudeConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<ClaudeConnection | undefined> {
  const config = await getClaudeConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      orgId,
      connectionId,
      apiKey: decryptConnectionSecret(config.apiKeyEnc, env),
    }
  )
}

/**
 * Create a connection with a checked key, or replace the key of
 * `connectionId` (a reconnect). Gives null when that connection does not
 * exist in the organization.
 */
export async function saveClaudeConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  apiKey: string
  /** The Claude organizations of the key, as the check found them. */
  organizations: NonNullable<ClaudeConnectionConfigStored["organizations"]>
}): Promise<string | null> {
  const { orgId, connectionId } = input
  const config = {
    apiKeyEnc: encryptConnectionSecret(input.apiKey, input.env),
    status: "installed",
    organizations: input.organizations,
  } satisfies ClaudeConnectionConfigStored
  const [row] = await withOrgDbContext(orgId, (db) =>
    connectionId
      ? db
          .update(connections)
          .set({
            config: sql`${connections.config} || ${JSON.stringify(config)}::jsonb`,
            updatedAt: new Date(),
          })
          .where(claudeRowWhere(orgId, connectionId))
          .returning()
      : db
          .insert(connections)
          .values({
            id: generateObjectId("con"),
            orgId,
            type: CONNECTION_TYPE_CLAUDE,
            config,
          })
          .returning(),
  )
  if (!row) return null
  await upsertConnectionDirectory(row)
  return row.id
}

/**
 * Mark the connection revoked after Claude refused its key. The update
 * applies only while the row still has that key, so a reconnect that saved a
 * new key stays installed.
 */
export async function markClaudeConnectionRevoked(
  connection: Pick<ClaudeConnection, "orgId" | "connectionId" | "apiKeyEnc">,
): Promise<void> {
  await withOrgDbContext(connection.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(claudeRowWithKey(connection)),
  )
}

/**
 * Save what the last sync wrote and saw. A concurrent edit of another key
 * stays. After a reconnect with a new key the update does nothing, because
 * the organizations are those of the old key.
 */
export async function saveClaudeSyncState(
  connection: Pick<ClaudeConnection, "orgId" | "connectionId" | "apiKeyEnc">,
  state: Required<
    Pick<ClaudeConnectionConfigStored, "artifacts" | "organizations">
  >,
): Promise<void> {
  await withOrgDbContext(connection.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(state)}::jsonb`,
      })
      .where(claudeRowWithKey(connection)),
  )
}

export async function deleteClaudeConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(claudeRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}
