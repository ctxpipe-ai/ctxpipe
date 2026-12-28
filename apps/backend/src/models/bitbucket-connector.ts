import { and, asc, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_BITBUCKET,
  connections,
} from "../db/schema/connections.js"
import {
  type BitbucketConnectionConfigStored,
  type BitbucketReadState,
  bitbucketConnectionConfigStoredSchema,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { generateObjectId } from "../lib/id.js"
import { log } from "../observability/logger.js"
import type { BitbucketWebhookSecret } from "../services/bitbucket/signature.js"
import {
  deleteConnectionDirectory,
  loadConnectionViaDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"

const bitbucketRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_BITBUCKET),
  )

/** The stored config of a connection, with its secrets still encrypted. */
export async function getBitbucketConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<BitbucketConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(bitbucketRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row
    ? bitbucketConnectionConfigStoredSchema.parse(row.config)
    : undefined
}

/** A connection with its access token decrypted. */
export type BitbucketConnection = BitbucketConnectionConfigStored & {
  accessToken: string
}

export async function getBitbucketConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<BitbucketConnection | undefined> {
  const config = await getBitbucketConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      accessToken: decryptConnectionSecret(config.accessTokenEnc, env),
    }
  )
}

/**
 * The connections of the organization whose token Bitbucket still accepts, the
 * oldest first, each with its access token still encrypted.
 */
export async function listInstalledBitbucketConnections(
  orgId: string,
): Promise<Array<{ id: string; accessTokenEnc: string }>> {
  const rows = await withOrgDbContext(orgId, (db) =>
    db
      .select({ id: connections.id, config: connections.config })
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_BITBUCKET),
        ),
      )
      .orderBy(asc(connections.createdAt), asc(connections.id)),
  )
  return rows.flatMap(({ id, config }) => {
    const { status, accessTokenEnc } =
      bitbucketConnectionConfigStoredSchema.parse(config)
    return status === "installed" ? [{ id, accessTokenEnc }] : []
  })
}

/**
 * Create a connection with a checked access token, or replace the token of
 * `connectionId` (a reconnect). A reconnect keeps the webhook secrets.
 * Gives the connection id, or undefined for an unknown connection.
 */
export async function saveBitbucketConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  accessToken: string
  /** The repository of the setup check: `<workspace>/<name>`. */
  repository: string
}): Promise<string | undefined> {
  const token = {
    repository: input.repository.toLowerCase(),
    accessTokenEnc: encryptConnectionSecret(input.accessToken, input.env),
    status: "installed" as const,
  }
  const { connectionId } = input
  const [row] = await withOrgDbContext(input.orgId, (db) =>
    connectionId
      ? db
          .update(connections)
          .set({
            config: sql`${connections.config} || ${JSON.stringify(token)}::jsonb`,
            updatedAt: new Date(),
          })
          .where(bitbucketRowWhere(input.orgId, connectionId))
          .returning()
      : db
          .insert(connections)
          .values({
            id: generateObjectId("con"),
            orgId: input.orgId,
            type: CONNECTION_TYPE_BITBUCKET,
            config: {
              ...token,
              webhookSecrets: [],
              requests: [],
              reads: {},
            } satisfies BitbucketConnectionConfigStored,
          })
          .returning(),
  )
  if (!row) return undefined
  await upsertConnectionDirectory(row)
  return row.id
}

/**
 * Save the secret of the webhook of one workspace or repository. It replaces
 * the earlier one of the same path, which stops at once. A connection keeps
 * the newest 50: one for each repository of a team without a workspace webhook.
 */
export async function addBitbucketWebhookSecret(input: {
  orgId: string
  connectionId: string
  env: Env
  path: string
  secret: string
}): Promise<boolean> {
  const path = input.path.toLowerCase()
  const secretEnc = encryptConnectionSecret(input.secret, input.env)
  return withOrgDbContext(input.orgId, async (db) => {
    const where = bitbucketRowWhere(input.orgId, input.connectionId)
    const [row] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!row) return false
    const config = bitbucketConnectionConfigStoredSchema.parse(row.config)
    const webhookSecrets = [
      ...config.webhookSecrets.filter((saved) => saved.path !== path),
      { path, secretEnc },
    ].slice(-50)
    await db
      .update(connections)
      .set({ config: { ...config, webhookSecrets }, updatedAt: new Date() })
      .where(where)
    return true
  })
}

/**
 * Mark the connection revoked after Bitbucket refused its token. The update
 * applies only while the row still has that token, so a reconnect that
 * saved a new token stays installed.
 */
export async function markBitbucketConnectionRevoked(input: {
  orgId: string
  connectionId: string
  accessTokenEnc: string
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
          bitbucketRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'accessTokenEnc' = ${input.accessTokenEnc}`,
        ),
      ),
  )
}

export async function deleteBitbucketConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(bitbucketRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The webhook route knows only the connection id from its path. Read the
 * row through the directory, without an org context.
 */
export async function getBitbucketWebhookTarget(
  connectionId: string,
  env: Env,
): Promise<
  { orgId: string; webhookSecrets: BitbucketWebhookSecret[] } | undefined
> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_BITBUCKET) return undefined
  const parsed = bitbucketConnectionConfigStoredSchema.safeParse(row.config)
  if (!parsed.success) return undefined
  try {
    return {
      orgId: row.orgId,
      webhookSecrets: parsed.data.webhookSecrets.map(({ path, secretEnc }) => ({
        path,
        secret: decryptConnectionSecret(secretEnc, env),
      })),
    }
  } catch {
    // A secret that does not decrypt (a changed key) gets the same answer as
    // an unknown connection, and the sender cannot tell them apart.
    log.warn({
      step: "bitbucket_webhook.decrypt",
      message: "A webhook secret of a Bitbucket connection does not decrypt",
      connectionId,
    })
    return undefined
  }
}

/**
 * The API requests that the mirror of one connection can send in one hour.
 * Bitbucket gives each token 1,000 an hour, so the other tools of the customer
 * keep the rest (ADR-095).
 */
export const BITBUCKET_REQUESTS_PER_HOUR = 600

const HOUR_MS = 60 * 60 * 1000

function requestsOfLastHour(
  requests: BitbucketConnectionConfigStored["requests"],
  now: Date,
) {
  return requests.filter(({ at }) => now.getTime() - Date.parse(at) < HOUR_MS)
}

/** The requests that the connection can still send in this hour. */
export function bitbucketRequestsLeft(
  config: BitbucketConnectionConfigStored,
  now = new Date(),
): number {
  const used = requestsOfLastHour(config.requests, now).reduce(
    (sum, { count }) => sum + count,
    0,
  )
  return Math.max(0, BITBUCKET_REQUESTS_PER_HOUR - used)
}

/**
 * Take up to `count` requests from the hour of the connection, and give the
 * number that it got. The row lock makes all syncs of the connection share the
 * one limit: each source, each Workspace, and the webhook reads.
 */
export async function takeBitbucketRequests(input: {
  orgId: string
  connectionId: string
  count: number
}): Promise<number> {
  return withOrgDbContext(input.orgId, async (db) => {
    const where = bitbucketRowWhere(input.orgId, input.connectionId)
    const [row] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!row) return 0
    const now = new Date()
    const config = bitbucketConnectionConfigStoredSchema.parse(row.config)
    const count = Math.min(input.count, bitbucketRequestsLeft(config, now))
    if (count === 0) return 0
    const requests = [
      ...requestsOfLastHour(config.requests, now),
      { at: now.toISOString(), count },
    ]
    await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{requests}', ${JSON.stringify(requests)}::jsonb)`,
      })
      .where(where)
    return count
  })
}

/** Save how far the mirror read each of these repositories. */
export async function saveBitbucketReads(input: {
  orgId: string
  connectionId: string
  reads: Record<string, BitbucketReadState>
}): Promise<void> {
  await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{reads}', coalesce(${connections.config}->'reads', '{}'::jsonb) || ${JSON.stringify(input.reads)}::jsonb)`,
      })
      .where(bitbucketRowWhere(input.orgId, input.connectionId)),
  )
}
