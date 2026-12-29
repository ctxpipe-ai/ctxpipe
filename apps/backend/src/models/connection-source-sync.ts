import { and, eq, sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { type ConnectionType, connections } from "../db/schema/connections.js"
import {
  buildkiteConnectionConfigStoredSchema,
  type ForgeSourceSync,
  notionConnectionConfigSchema,
  pagerdutyConnectionConfigStoredSchema,
  plainConnectionConfigStoredSchema,
  type SourceSyncState,
} from "../lib/connection-config.js"

/** The connection types whose stored config has a {@link SourceSyncState}. */
export type ItemSyncConnectionType = Exclude<
  ConnectionType,
  "forge" | "github" | "linear" | "slack"
>

/**
 * Save the Workspace sources sync state of a connection (ADR-050). It changes
 * only `config.sourceSync`, so a concurrent edit of other keys (for example a
 * token refresh) stays.
 */
export async function saveConnectionSourceSync(
  input: { orgId: string; connectionId: string } & (
    | { type: "forge"; sourceSync: ForgeSourceSync }
    | { type: ItemSyncConnectionType; sourceSync: SourceSyncState }
  ),
): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{sourceSync}', ${JSON.stringify(input.sourceSync)}::jsonb)`,
      })
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.type, input.type),
        ),
      ),
  )
}

/** The stored config of each type: it has the status and the sync state. */
const storedSchemas = {
  buildkite: buildkiteConnectionConfigStoredSchema,
  notion: notionConnectionConfigSchema,
  pagerduty: pagerdutyConnectionConfigStoredSchema,
  plain: plainConnectionConfigStoredSchema,
}

/** The status and the sync state of a connection, with no decrypt of its secrets. */
export async function getConnectionSyncStatus(input: {
  type: keyof typeof storedSchemas
  orgId: string
  connectionId: string
}) {
  const [row] = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(
        and(
          eq(connections.id, input.connectionId),
          eq(connections.orgId, input.orgId),
          eq(connections.type, input.type),
        ),
      ),
  )
  if (!row) return {}
  const { status, sourceSync } = storedSchemas[input.type].parse(row.config)
  return { status, sourceSync }
}
