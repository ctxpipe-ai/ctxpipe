import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { type Db, withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_GOOGLE_DRIVE,
  connections,
} from "../db/schema/connections.js"
import {
  type GoogleDriveConnectionConfigStored,
  googleDriveConnectionConfigStoredSchema,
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
import type { ConnectionRow } from "./connection-rows.js"
import {
  type ConnectionTokens,
  refreshConnectionTokens,
} from "./connection-token-refresh.js"

/**
 * The most picked files of one connection. The list is in the config of the
 * connection row.
 */
const MAX_PICKED_FILES = 1000

/** A connection with its tokens decrypted. Never return it from a route. */
export type GoogleDriveConnection = Omit<
  GoogleDriveConnectionConfigStored,
  "accessTokenEnc" | "refreshTokenEnc"
> & {
  id: string
  orgId: string
  accessToken: string
  refreshToken: string
}

const parseConfig = (row: { config: unknown }) =>
  googleDriveConnectionConfigStoredSchema.parse(row.config)

function toConnection(row: ConnectionRow, env: Env): GoogleDriveConnection {
  const { accessTokenEnc, refreshTokenEnc, ...config } = parseConfig(row)
  return {
    ...config,
    id: row.id,
    orgId: row.orgId,
    accessToken: decryptConnectionSecret(accessTokenEnc, env),
    refreshToken: decryptConnectionSecret(refreshTokenEnc, env),
  }
}

const encryptedTokens = (
  tokens: { accessToken: string; refreshToken: string },
  env: Env,
) => ({
  accessTokenEnc: encryptConnectionSecret(tokens.accessToken, env),
  refreshTokenEnc: encryptConnectionSecret(tokens.refreshToken, env),
})

const rowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_GOOGLE_DRIVE),
  )

const readRow = (db: Db, orgId: string, connectionId: string) =>
  db
    .select()
    .from(connections)
    .where(rowWhere(orgId, connectionId))
    .for("update")
    .limit(1)
    .then((rows) => rows[0])

export async function getGoogleDriveConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GoogleDriveConnection | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db.select().from(connections).where(rowWhere(orgId, connectionId)).limit(1),
  )
  return row ? toConnection(row, env) : undefined
}

/** The status of a connection, without a decrypt of its tokens. */
export async function getGoogleDriveConnectionStatus(
  orgId: string,
  connectionId: string,
): Promise<GoogleDriveConnectionConfigStored["status"] | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(rowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? parseConfig(row).status : undefined
}

/**
 * Save a Google account that a person just connected. The same account in
 * the same organization keeps its row, so its sources stay valid.
 * `connectionId` names the row of a reconnect: another account is refused,
 * because it cannot read the files that the sources name.
 */
export async function saveGoogleDriveConnection(input: {
  orgId: string
  env: Env
  connectionId?: string
  ownerUserId: string
  account: { id: string; name: string }
  tokens: {
    accessToken: string
    refreshToken: string
    accessTokenExpiresAt: string
  }
}): Promise<
  | { ok: true; connectionId: string; isNew: boolean }
  | { ok: false; reason: "removed" | "other_account" }
> {
  const { orgId, account } = input
  const patch = {
    accountId: account.id,
    accountName: account.name,
    ownerUserId: input.ownerUserId,
    ...encryptedTokens(input.tokens, input.env),
    accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
    status: "installed" as const,
  }
  const saved = await withOrgDbContext(orgId, async (db) => {
    // Two callbacks for one account at the same time make one row.
    await db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`google-drive:${orgId}:${account.id}`}, 0))`,
    )
    const [current] = await db
      .select()
      .from(connections)
      .where(
        input.connectionId
          ? rowWhere(orgId, input.connectionId)
          : and(
              eq(connections.orgId, orgId),
              eq(connections.type, CONNECTION_TYPE_GOOGLE_DRIVE),
              sql`${connections.config}->>'accountId' = ${account.id}`,
            ),
      )
      .limit(1)
      .for("update")
    if (!current) {
      if (input.connectionId) return "removed" as const
      const [row] = await db
        .insert(connections)
        .values({
          id: generateObjectId("con"),
          orgId,
          type: CONNECTION_TYPE_GOOGLE_DRIVE,
          config: {
            ...patch,
            pickedFiles: [],
          } satisfies GoogleDriveConnectionConfigStored,
        })
        .returning()
      return { row, isNew: true }
    }
    if (parseConfig(current).accountId !== account.id)
      return "other_account" as const
    const [row] = await db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(rowWhere(orgId, current.id))
      .returning()
    return { row, isNew: false }
  })
  if (typeof saved === "string") return { ok: false, reason: saved }
  if (!saved.row) throw new Error("Failed to save the Google Drive connection")
  await upsertConnectionDirectory(saved.row)
  return { ok: true, connectionId: saved.row.id, isNew: saved.isNew }
}

/** Refresh the tokens that `connection` holds, and save the new ones. */
export function refreshGoogleDriveConnectionTokens(input: {
  connection: GoogleDriveConnection
  env: Env
  refresh: Parameters<typeof refreshConnectionTokens>[0]["refresh"]
}): Promise<ConnectionTokens> {
  const { connection, env } = input
  return refreshConnectionTokens({
    type: CONNECTION_TYPE_GOOGLE_DRIVE,
    label: "Google Drive",
    orgId: connection.orgId,
    connectionId: connection.id,
    // A copy: a call at the same time can put new tokens in `connection`.
    expected: {
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
    },
    readTokens: (row) => toConnection(row, env),
    withTokens: (row, tokens) => ({
      ...parseConfig(row),
      ...encryptedTokens(
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? connection.refreshToken,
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
 * Mark the connection revoked after Google refused its refresh token. A row
 * with another refresh token has a reconnect after this read, and stays as
 * it is.
 */
export async function markGoogleDriveConnectionRevoked(
  connection: GoogleDriveConnection,
  env: Env,
): Promise<void> {
  await withOrgDbContext(connection.orgId, async (db) => {
    const row = await readRow(db, connection.orgId, connection.id)
    if (!row || toConnection(row, env).refreshToken !== connection.refreshToken)
      return
    await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(eq(connections.id, row.id))
  })
}

/**
 * Add picked files to a connection. A file that is there gets its new name.
 * Gives null when the connection does not exist or the list would be too long.
 */
export async function addGoogleDrivePickedFiles(input: {
  orgId: string
  connectionId: string
  files: GoogleDriveConnectionConfigStored["pickedFiles"]
}): Promise<GoogleDriveConnectionConfigStored["pickedFiles"] | null> {
  return withOrgDbContext(input.orgId, async (db) => {
    const row = await readRow(db, input.orgId, input.connectionId)
    if (!row) return null
    const files = [
      ...new Map(
        [...parseConfig(row).pickedFiles, ...input.files].map((file) => [
          file.id,
          file,
        ]),
      ).values(),
    ]
    if (files.length > MAX_PICKED_FILES) return null
    await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{pickedFiles}', ${JSON.stringify(files)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(eq(connections.id, row.id))
    return files
  })
}

export async function deleteGoogleDriveConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(rowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}
