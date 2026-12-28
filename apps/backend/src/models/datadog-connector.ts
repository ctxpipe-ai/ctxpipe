import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_DATADOG,
  connections,
} from "../db/schema/connections.js"
import type { DatadogSite } from "../domain/workspace-sources/providers/datadog.js"
import {
  type DatadogConnectionConfigStored,
  datadogConnectionConfigStoredSchema,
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

const datadogRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_DATADOG),
  )

/** The stored config of a connection, with its access token still encrypted. */
export async function getDatadogConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<DatadogConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(datadogRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? datadogConnectionConfigStoredSchema.parse(row.config) : undefined
}

/** A connection with its access token decrypted. */
export type DatadogConnection = DatadogConnectionConfigStored & {
  orgId: string
  connectionId: string
  accessToken: string
}

export async function getDatadogConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<DatadogConnection | undefined> {
  const config = await getDatadogConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      orgId,
      connectionId,
      accessToken: decryptConnectionSecret(config.accessTokenEnc, env),
    }
  )
}

/**
 * Create a connection with a checked access token, or replace the token of
 * `connectionId` (a reconnect). A reconnect keeps the site and the Datadog
 * organization, so the sources of the connection stay valid.
 */
export async function saveDatadogConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  site: DatadogSite
  organization: { id: string; name: string }
  accessToken: string
}): Promise<
  { ok: true; connectionId: string } | { ok: false; status: 404 | 409 }
> {
  const { orgId, connectionId, site, organization } = input
  const token = {
    datadogOrgName: organization.name,
    accessTokenEnc: encryptConnectionSecret(input.accessToken, input.env),
    status: "installed" as const,
  }
  const row = await withOrgDbContext(orgId, async (db) => {
    if (!connectionId) {
      const [inserted] = await db
        .insert(connections)
        .values({
          id: generateObjectId("con"),
          orgId,
          type: CONNECTION_TYPE_DATADOG,
          config: {
            site,
            datadogOrgId: organization.id,
            ...token,
          } satisfies DatadogConnectionConfigStored,
        })
        .returning()
      return inserted
    }
    const where = datadogRowWhere(orgId, connectionId)
    const [current] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!current) return 404 as const
    const config = datadogConnectionConfigStoredSchema.parse(current.config)
    if (config.site !== site || config.datadogOrgId !== organization.id)
      return 409 as const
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
  if (!row) throw new Error("Failed to save the Datadog connection")
  await upsertConnectionDirectory(row)
  return { ok: true, connectionId: row.id }
}

/**
 * Mark the connection revoked after Datadog refused its token. The update
 * applies only while the row still has that token, so a reconnect that
 * saved a new token stays installed.
 */
export async function markDatadogConnectionRevoked(
  connection: Pick<
    DatadogConnection,
    "orgId" | "connectionId" | "accessTokenEnc"
  >,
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
          datadogRowWhere(connection.orgId, connection.connectionId),
          sql`${connections.config}->>'accessTokenEnc' = ${connection.accessTokenEnc}`,
        ),
      ),
  )
}

export async function deleteDatadogConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(datadogRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}
