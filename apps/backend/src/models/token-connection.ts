import { and, asc, eq, sql } from "drizzle-orm"
import { z } from "zod"

import { withOrgDbContext } from "../db/client.js"
import { type ConnectionType, connections } from "../db/schema/connections.js"

/**
 * The operations that the connections with a pasted access token share. Each
 * one stores `status` and `accessTokenEnc` in its config (ADR-085, ADR-095).
 */
const tokenConfigSchema = z.object({
  status: z.enum(["installed", "revoked"]),
  accessTokenEnc: z.string().min(1),
})

/**
 * The connections of the organization whose token the host still accepts, the
 * oldest first, each with its access token still encrypted.
 */
export async function listInstalledTokenConnections(
  type: ConnectionType,
  orgId: string,
): Promise<Array<{ id: string; accessTokenEnc: string }>> {
  const rows = await withOrgDbContext(orgId, (db) =>
    db
      .select({ id: connections.id, config: connections.config })
      .from(connections)
      .where(and(eq(connections.orgId, orgId), eq(connections.type, type)))
      .orderBy(asc(connections.createdAt), asc(connections.id)),
  )
  return rows.flatMap(({ id, config }) => {
    const { status, accessTokenEnc } = tokenConfigSchema.parse(config)
    return status === "installed" ? [{ id, accessTokenEnc }] : []
  })
}

/**
 * Mark the connection revoked after the host refused its token. The update
 * applies only while the row still has that token, so a reconnect that saved a
 * new token stays installed.
 */
export async function markTokenConnectionRevoked(
  type: ConnectionType,
  input: { orgId: string; connectionId: string; accessTokenEnc: string },
): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.orgId, input.orgId),
          eq(connections.type, type),
          sql`${connections.config}->>'accessTokenEnc' = ${input.accessTokenEnc}`,
        ),
      ),
  )
}
