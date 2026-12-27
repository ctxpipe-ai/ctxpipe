import { and, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_SENTRY,
  connections,
} from "../db/schema/connections.js"
import {
  type SentryApiHost,
  type SentryConnectionConfigStored,
  sentryConnectionConfigStoredSchema,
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

/** A Sentry connection with its token decrypted. */
export type SentryConnection = {
  id: string
  orgId: string
  organizationSlug: string
  apiHost: SentryApiHost
  apiToken: string
  /** The ciphertext, to compare and set when the token stops working. */
  apiTokenEnc: string
  status: SentryConnectionConfigStored["status"]
  sourceSync: SentryConnectionConfigStored["sourceSync"]
}

const sentryRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_SENTRY),
  )

/** The stored config of a connection, with its secrets still encrypted. */
export async function getSentryConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<SentryConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(sentryRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? sentryConnectionConfigStoredSchema.parse(row.config) : undefined
}

export async function getSentryConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<SentryConnection | undefined> {
  const config = await getSentryConnectionConfig(orgId, connectionId)
  return config
    ? {
        id: connectionId,
        orgId,
        organizationSlug: config.organizationSlug,
        apiHost: config.apiHost,
        apiToken: decryptConnectionSecret(config.apiTokenEnc, env),
        apiTokenEnc: config.apiTokenEnc,
        status: config.status,
        sourceSync: config.sourceSync,
      }
    : undefined
}

/**
 * Create a connection with a checked token, or replace the credentials of
 * `connectionId` (a reconnect). A reconnect keeps the organization, so the
 * sources of the connection stay valid.
 */
export async function saveSentryConnection(input: {
  orgId: string
  env: Env
  connectionId?: string
  organizationSlug: string
  apiHost: SentryApiHost
  apiToken: string
  /** Without it, a reconnect keeps the saved secret. */
  clientSecret?: string
}): Promise<
  { ok: true; connectionId: string } | { ok: false; status: 404 | 409 }
> {
  const config = {
    organizationSlug: input.organizationSlug,
    apiHost: input.apiHost,
    apiTokenEnc: encryptConnectionSecret(input.apiToken, input.env),
    ...(input.clientSecret
      ? {
          clientSecretEnc: encryptConnectionSecret(
            input.clientSecret,
            input.env,
          ),
        }
      : {}),
    status: "installed",
  } satisfies Partial<SentryConnectionConfigStored>
  const row = await withOrgDbContext(input.orgId, async (db) => {
    if (!input.connectionId) {
      const [inserted] = await db
        .insert(connections)
        .values({
          id: generateObjectId("con"),
          orgId: input.orgId,
          type: CONNECTION_TYPE_SENTRY,
          config,
        })
        .returning()
      return inserted
    }
    const [current] = await db
      .select()
      .from(connections)
      .where(sentryRowWhere(input.orgId, input.connectionId))
      .limit(1)
    if (!current) return 404 as const
    if (
      sentryConnectionConfigStoredSchema.parse(current.config)
        .organizationSlug !== input.organizationSlug
    )
      return 409 as const
    const [updated] = await db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(config)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(sentryRowWhere(input.orgId, input.connectionId))
      .returning()
    return updated
  })
  if (row === 404 || row === 409) return { ok: false, status: row }
  if (!row) throw new Error("Failed to save the Sentry connection")
  await upsertConnectionDirectory(row)
  return { ok: true, connectionId: row.id }
}

/**
 * Mark the connection revoked after Sentry refused its token. The update
 * applies only while the row still has that token, so a reconnect that saved
 * a new token stays installed.
 */
export async function markSentryConnectionRevoked(input: {
  orgId: string
  connectionId: string
  apiTokenEnc: string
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
          sentryRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'apiTokenEnc' = ${input.apiTokenEnc}`,
        ),
      ),
  )
}

export async function deleteSentryConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(sentryRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The webhook route knows only the connection id from its path. Read the row
 * through the directory, without an org context.
 */
export async function getSentryWebhookTarget(
  connectionId: string,
  env: Env,
): Promise<
  | {
      orgId: string
      status: SentryConnectionConfigStored["status"]
      clientSecret: string
    }
  | undefined
> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_SENTRY) return undefined
  const parsed = sentryConnectionConfigStoredSchema.safeParse(row.config)
  if (!parsed.success) return undefined
  try {
    return {
      orgId: row.orgId,
      status: parsed.data.status,
      clientSecret: decryptConnectionSecret(parsed.data.clientSecretEnc, env),
    }
  } catch {
    // A secret that does not decrypt (a changed key) gets the same answer as
    // an unknown connection, and the sender cannot tell them apart.
    log.warn({
      step: "sentry_webhook.decrypt",
      message: "The client secret of a Sentry connection does not decrypt",
      connectionId,
    })
    return undefined
  }
}
