import { and, eq, sql } from "drizzle-orm"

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
import {
  deleteConnectionDirectory,
  loadConnectionViaDirectory,
  upsertConnectionDirectory,
} from "./connection-directory.js"
import {
  listInstalledTokenConnections,
  markTokenConnectionRevoked,
} from "./token-connection.js"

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

export const listInstalledBitbucketConnections = (orgId: string) =>
  listInstalledTokenConnections(CONNECTION_TYPE_BITBUCKET, orgId)

/**
 * Create a connection with a checked access token, or replace the token of
 * `connectionId` (a reconnect). A reconnect keeps the webhook secret.
 * Gives the connection id, or undefined for an unknown connection.
 */
export async function saveBitbucketConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  accessToken: string
  /** The repository of the setup check: `<workspace>/<name>`. */
  repository: string
  /** The API requests that the check of a new connection used. */
  requests: number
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
              requests: [
                { at: new Date().toISOString(), count: input.requests },
              ],
              reads: {},
            } satisfies BitbucketConnectionConfigStored,
          })
          .returning(),
  )
  if (!row) return undefined
  await upsertConnectionDirectory(row)
  return row.id
}

/** Save the secret of the webhooks. It replaces the earlier one at once. */
export async function saveBitbucketWebhookSecret(input: {
  orgId: string
  connectionId: string
  env: Env
  secret: string
}): Promise<boolean> {
  const secret = {
    webhookSecretEnc: encryptConnectionSecret(input.secret, input.env),
  }
  const saved = await withOrgDbContext(input.orgId, (db) =>
    db
      .update(connections)
      .set({
        config: sql`${connections.config} || ${JSON.stringify(secret)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(bitbucketRowWhere(input.orgId, input.connectionId))
      .returning({ id: connections.id }),
  )
  return saved.length > 0
}

export const markBitbucketConnectionRevoked = (
  input: Parameters<typeof markTokenConnectionRevoked>[1],
) => markTokenConnectionRevoked(CONNECTION_TYPE_BITBUCKET, input)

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
): Promise<{ orgId: string; webhookSecret: string } | undefined> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_BITBUCKET) return undefined
  const parsed = bitbucketConnectionConfigStoredSchema.safeParse(row.config)
  if (!parsed.data?.webhookSecretEnc) return undefined
  try {
    return {
      orgId: row.orgId,
      webhookSecret: decryptConnectionSecret(parsed.data.webhookSecretEnc, env),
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

const MINUTE_MS = 60 * 1000

/**
 * Take one API request of the connection, just before you send it. False when
 * the hour has none left. The row lock makes all reads of the connection share
 * the one limit: each source, each Workspace, the webhook reads, the access
 * checks, and the token check and the list of the setup.
 */
export async function takeBitbucketRequest(input: {
  orgId: string
  connectionId: string
}): Promise<boolean> {
  return withOrgDbContext(input.orgId, async (db) => {
    const where = bitbucketRowWhere(input.orgId, input.connectionId)
    const [row] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!row) return false
    const now = new Date()
    const minute = (time: number) => Math.floor(time / MINUTE_MS)
    const recent = bitbucketConnectionConfigStoredSchema
      .parse(row.config)
      .requests.filter(
        ({ at }) => now.getTime() - Date.parse(at) < 60 * MINUTE_MS,
      )
    const used = recent.reduce((sum, { count }) => sum + count, 0)
    // Bitbucket gives each token 1,000 an hour. The other tools of the customer
    // keep the rest (ADR-095).
    if (used >= 600) return false
    const last = recent.at(-1)
    const same = last && minute(Date.parse(last.at)) === minute(now.getTime())
    const requests = [
      ...(same ? recent.slice(0, -1) : recent),
      { at: now.toISOString(), count: (same ? last.count : 0) + 1 },
    ]
    await db
      .update(connections)
      .set({
        config: sql`jsonb_set(${connections.config}, '{requests}', ${JSON.stringify(requests)}::jsonb)`,
      })
      .where(where)
    return true
  })
}

/** Save the position of the mirror in each of these repositories. */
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
