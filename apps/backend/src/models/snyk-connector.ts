import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import { CONNECTION_TYPE_SNYK, connections } from "../db/schema/connections.js"
import type { SnykRegion } from "../domain/workspace-sources/providers/snyk.js"
import {
  type SnykConnectionConfigStored,
  snykConnectionConfigStoredSchema,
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

const snykRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_SNYK),
  )

/** The stored config of a connection, with its token still encrypted. */
export async function getSnykConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<SnykConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(snykRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? snykConnectionConfigStoredSchema.parse(row.config) : undefined
}

/** A connection with its token decrypted. */
export type SnykConnection = SnykConnectionConfigStored & {
  orgId: string
  connectionId: string
  apiToken: string
}

export async function getSnykConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<SnykConnection | undefined> {
  const config = await getSnykConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      orgId,
      connectionId,
      apiToken: decryptConnectionSecret(config.apiTokenEnc, env),
    }
  )
}

/**
 * Create a connection with a checked token, or replace the token of
 * `connectionId` (a reconnect). A reconnect keeps the region, because the ids
 * of the sources exist only there.
 */
export async function saveSnykConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  region: SnykRegion
  accountName: string
  apiToken: string
}): Promise<
  { ok: true; connectionId: string } | { ok: false; status: 404 | 409 }
> {
  const { orgId, connectionId, region } = input
  const token = {
    accountName: input.accountName,
    apiTokenEnc: encryptConnectionSecret(input.apiToken, input.env),
    status: "installed" as const,
  }
  const row = await withOrgDbContext(orgId, async (db) => {
    if (!connectionId) {
      const [inserted] = await db
        .insert(connections)
        .values({
          id: generateObjectId("con"),
          orgId,
          type: CONNECTION_TYPE_SNYK,
          config: { region, ...token } satisfies SnykConnectionConfigStored,
        })
        .returning()
      return inserted
    }
    const where = snykRowWhere(orgId, connectionId)
    const [current] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!current) return 404 as const
    const config = snykConnectionConfigStoredSchema.parse(current.config)
    if (config.region !== region) return 409 as const
    const [updated] = await db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(token)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(where)
      .returning()
    return updated
  })
  if (row === 404 || row === 409) return { ok: false, status: row }
  if (!row) throw new Error("Failed to save the Snyk connection")
  await upsertConnectionDirectory(row)
  return { ok: true, connectionId: row.id }
}

/**
 * Mark the connection revoked after Snyk refused its token. The update
 * applies only while the row still has that token, so a reconnect that
 * saved a new token stays installed.
 */
export async function markSnykConnectionRevoked(
  connection: Pick<SnykConnection, "orgId" | "connectionId" | "apiTokenEnc">,
): Promise<void> {
  await withOrgDbContext(connection.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          snykRowWhere(connection.orgId, connection.connectionId),
          sql`${connections.config}->>'apiTokenEnc' = ${connection.apiTokenEnc}`,
        ),
      ),
  )
}

/** Save why the last sync did not read some projects. Other keys stay. */
export async function saveSnykSyncProblems(
  connection: Pick<SnykConnection, "orgId" | "connectionId">,
  problems: Record<string, string>,
): Promise<void> {
  await withOrgDbContext(connection.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{syncProblems}', ${JSON.stringify(problems)}::jsonb)`,
      })
      .where(snykRowWhere(connection.orgId, connection.connectionId)),
  )
}

export async function deleteSnykConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(snykRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}
