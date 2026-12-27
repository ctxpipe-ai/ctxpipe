import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_INCIDENT_IO,
  connections,
} from "../db/schema/connections.js"
import {
  type IncidentIoConnectionConfigStored,
  type IncidentIoSyncProblem,
  incidentIoConnectionConfigStoredSchema,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { generateObjectId } from "../lib/id.js"
import { log } from "../observability/logger.js"
import {
  deleteConnectionDirectory,
  loadConnectionViaDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"
import type { ConnectionRow } from "./connection-rows.js"

/** An incident.io connection with its API key decrypted. */
export type IncidentIoConnection = {
  id: string
  orgId: string
  organizationSlug: string
  apiKey: string
  /** The ciphertext, to compare and set when the key stops working. */
  apiKeyEnc: string
  hasWebhookSecret: boolean
  status: IncidentIoConnectionConfigStored["status"]
  sourceSync: IncidentIoConnectionConfigStored["sourceSync"]
  syncProblem: IncidentIoSyncProblem | null
}

function toConnection(row: ConnectionRow, env: Env): IncidentIoConnection {
  const config = incidentIoConnectionConfigStoredSchema.parse(row.config)
  return {
    id: row.id,
    orgId: row.orgId,
    organizationSlug: config.organizationSlug,
    apiKey: decryptConnectionSecret(config.apiKeyEnc, env),
    apiKeyEnc: config.apiKeyEnc,
    hasWebhookSecret: Boolean(config.webhookSecretEnc),
    status: config.status,
    sourceSync: config.sourceSync,
    syncProblem: config.syncProblem ?? null,
  }
}

const incidentIoRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_INCIDENT_IO),
  )

export async function getIncidentIoConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<IncidentIoConnection | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select()
      .from(connections)
      .where(incidentIoRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? toConnection(row, env) : undefined
}

/** The health of a connection, without a decrypt of its secrets. */
export async function getIncidentIoConnectionHealth(
  orgId: string,
  connectionId: string,
): Promise<
  Pick<IncidentIoConnectionConfigStored, "status" | "syncProblem"> | undefined
> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(incidentIoRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row
    ? incidentIoConnectionConfigStoredSchema.parse(row.config)
    : undefined
}

/**
 * Create a connection with a checked API key, or replace the key
 * of `connectionId` (a reconnect). A reconnect keeps the organization, so
 * the sources of the connection stay valid.
 */
export async function saveIncidentIoConnection(input: {
  orgId: string
  env: Env
  connectionId?: string
  organizationSlug: string
  apiKey: string
}): Promise<
  { ok: true; connectionId: string } | { ok: false; status: 404 | 409 }
> {
  const apiKeyEnc = encryptConnectionSecret(input.apiKey.trim(), input.env)
  const row = await withOrgDbContext(input.orgId, async (db) => {
    if (!input.connectionId) {
      const [inserted] = await db
        .insert(connections)
        .values({
          id: generateObjectId("con"),
          orgId: input.orgId,
          type: CONNECTION_TYPE_INCIDENT_IO,
          config: {
            organizationSlug: input.organizationSlug,
            apiKeyEnc,
            status: "installed",
          } satisfies IncidentIoConnectionConfigStored,
        })
        .returning()
      return inserted
    }
    const [current] = await db
      .select()
      .from(connections)
      .where(incidentIoRowWhere(input.orgId, input.connectionId))
      .limit(1)
    if (!current) return 404 as const
    const config = incidentIoConnectionConfigStoredSchema.parse(current.config)
    if (config.organizationSlug !== input.organizationSlug) return 409 as const
    const [updated] = await db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify({
          apiKeyEnc,
          status: "installed",
          syncProblem: null,
        })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(incidentIoRowWhere(input.orgId, input.connectionId))
      .returning()
    return updated
  })
  if (row === 404 || row === 409) return { ok: false, status: row }
  if (!row) throw new Error("Failed to save the incident.io connection")
  await upsertConnectionDirectory(row)
  return { ok: true, connectionId: row.id }
}

/** Save the signing secret of the webhook endpoint that the admin added in incident.io. */
export async function saveIncidentIoWebhookSecret(input: {
  orgId: string
  connectionId: string
  env: Env
  webhookSecret: string
}): Promise<boolean> {
  const webhookSecretEnc = encryptConnectionSecret(
    input.webhookSecret.trim(),
    input.env,
  )
  const updated = await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{webhookSecretEnc}', ${JSON.stringify(webhookSecretEnc)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(incidentIoRowWhere(input.orgId, input.connectionId))
      .returning({ id: connections.id }),
  )
  return updated.length > 0
}

/**
 * Mark the connection revoked after incident.io refused its key. The update
 * applies only while the row still has that key, so a reconnect that
 * saved a new key stays installed.
 */
export async function markIncidentIoConnectionRevoked(input: {
  orgId: string
  connectionId: string
  apiKeyEnc: string
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{status}', '"revoked"'::jsonb)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          incidentIoRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'apiKeyEnc' = ${input.apiKeyEnc}`,
        ),
      ),
  )
}

/**
 * Save the data problem of the last full sync, or null when it had none. As
 * for a revoke, a reconnect that saved a new key wins.
 */
export async function saveIncidentIoSyncProblem(input: {
  orgId: string
  connectionId: string
  apiKeyEnc: string
  problem: IncidentIoSyncProblem | null
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify({ syncProblem: input.problem })}::jsonb`,
      })
      .where(
        and(
          incidentIoRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'apiKeyEnc' = ${input.apiKeyEnc}`,
        ),
      ),
  )
}

export async function deleteIncidentIoConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(incidentIoRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The webhook route knows only the connection id from its path. Read the
 * row through the directory, without an org context.
 */
export async function getIncidentIoWebhookTarget(
  connectionId: string,
  env: Env,
): Promise<
  | {
      orgId: string
      status: "installed" | "revoked"
      webhookSecret: string | null
    }
  | undefined
> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_INCIDENT_IO) return undefined
  const parsed = incidentIoConnectionConfigStoredSchema.safeParse(row.config)
  if (!parsed.success) return undefined
  const config = parsed.data
  let webhookSecret: string | null = null
  if (config.webhookSecretEnc) {
    try {
      webhookSecret = decryptConnectionSecret(config.webhookSecretEnc, env)
    } catch {
      // A secret that does not decrypt (a changed key) gets the same answer
      // as an unknown connection, and the sender cannot tell them apart.
      log.warn({
        step: "incident_io_webhook.decrypt",
        message:
          "The signing secret of an incident.io connection does not decrypt",
        connectionId,
      })
      return undefined
    }
  }
  return { orgId: row.orgId, status: config.status, webhookSecret }
}
