import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_GRANOLA,
  connections,
} from "../db/schema/connections.js"
import {
  type GranolaConnectionConfigStored,
  granolaConnectionConfigStoredSchema,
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

const granolaRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_GRANOLA),
  )

/** The stored config of a connection. The secrets in it stay encrypted. */
export async function getGranolaConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<GranolaConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(granolaRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? granolaConnectionConfigStoredSchema.parse(row.config) : undefined
}

/** A connection with its API key decrypted, for a request to Granola. */
export async function getGranolaConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<(GranolaConnectionConfigStored & { apiKey: string }) | undefined> {
  const config = await getGranolaConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      apiKey: decryptConnectionSecret(config.apiKeyEnc, env),
    }
  )
}

/**
 * Create a connection with a checked API key, or replace the key of
 * `connectionId` (a reconnect). A reconnect keeps the name. Gives the id of
 * the connection, or undefined when the organization has no such connection.
 */
export async function saveGranolaConnection(input: {
  orgId: string
  env: Env
  apiKey: string
  target: { connectionId: string } | { workspaceName: string }
}): Promise<string | undefined> {
  const apiKeyEnc = encryptConnectionSecret(input.apiKey, input.env)
  const { target } = input
  const [row] = await withOrgDbContext(input.orgId, (db) =>
    "connectionId" in target
      ? db
          .update(connections)
          .set({
            config: sql`${connections.config} || ${JSON.stringify({
              apiKeyEnc,
              status: "installed",
              syncProblem: null,
            })}::jsonb`,
            updatedAt: new Date(),
          })
          .where(granolaRowWhere(input.orgId, target.connectionId))
          .returning()
      : db
          .insert(connections)
          .values({
            id: generateObjectId("con"),
            orgId: input.orgId,
            type: CONNECTION_TYPE_GRANOLA,
            config: {
              workspaceName: target.workspaceName,
              apiKeyEnc,
              status: "installed",
            } satisfies GranolaConnectionConfigStored,
          })
          .returning(),
  )
  if (!row) return undefined
  await upsertConnectionDirectory(row)
  return row.id
}

/** Save the signing secret of the webhook that the admin added in Granola. */
export async function saveGranolaWebhookSecret(input: {
  orgId: string
  connectionId: string
  env: Env
  webhookSecret: string
}): Promise<boolean> {
  const webhookSecretEnc = encryptConnectionSecret(
    input.webhookSecret,
    input.env,
  )
  const updated = await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{webhookSecretEnc}', ${JSON.stringify(webhookSecretEnc)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(granolaRowWhere(input.orgId, input.connectionId))
      .returning({ id: connections.id }),
  )
  return updated.length > 0
}

/**
 * Mark the connection revoked after Granola refused its key. The update
 * applies only while the row still has that key, so a reconnect that
 * saved a new key stays installed.
 */
export async function markGranolaConnectionRevoked(input: {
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
          granolaRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'apiKeyEnc' = ${input.apiKeyEnc}`,
        ),
      ),
  )
}

/**
 * Save the result of the last sync: its problem, or null, and the hashes of
 * the copies. As for a revoke, a reconnect that saved a new key wins.
 */
export async function saveGranolaSyncResult(input: {
  orgId: string
  connectionId: string
  apiKeyEnc: string
  result: Pick<GranolaConnectionConfigStored, "syncProblem" | "copies">
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(input.result)}::jsonb`,
      })
      .where(
        and(
          granolaRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'apiKeyEnc' = ${input.apiKeyEnc}`,
        ),
      ),
  )
}

/**
 * Save the first day of each folder of a Workspace that has none, and give all
 * first days. A day that is there stays.
 */
export async function startGranolaFolders(input: {
  orgId: string
  connectionId: string
  /** Keyed `<workspace id>/<folder id>`. */
  starts: Record<string, string>
}): Promise<Record<string, string>> {
  const [row] = await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{folderStarts}', ${JSON.stringify(input.starts)}::jsonb || coalesce(${connections.config}->'folderStarts', '{}'::jsonb))`,
      })
      .where(granolaRowWhere(input.orgId, input.connectionId))
      .returning({ config: connections.config }),
  )
  if (!row) throw new Error("The Granola connection does not exist")
  return (
    granolaConnectionConfigStoredSchema.parse(row.config).folderStarts ?? {}
  )
}

export async function deleteGranolaConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(granolaRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The webhook route knows only the connection id from its path. Read the
 * row through the directory, without an org context.
 */
export async function getGranolaWebhookTarget(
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
  if (row?.type !== CONNECTION_TYPE_GRANOLA) return undefined
  const parsed = granolaConnectionConfigStoredSchema.safeParse(row.config)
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
        step: "granola_webhook.decrypt",
        message: "The signing secret of a Granola connection does not decrypt",
        connectionId,
      })
      return undefined
    }
  }
  return { orgId: row.orgId, status: config.status, webhookSecret }
}
