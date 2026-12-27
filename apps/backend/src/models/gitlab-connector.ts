import { and, asc, eq, sql } from "drizzle-orm"

import type { Env } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_GITLAB,
  connections,
} from "../db/schema/connections.js"
import {
  type GitlabConnectionConfigStored,
  gitlabConnectionConfigStoredSchema,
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

const gitlabRowWhere = (orgId: string, connectionId: string) =>
  and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, CONNECTION_TYPE_GITLAB),
  )

/** The stored config of a connection, with its secrets still encrypted. */
export async function getGitlabConnectionConfig(
  orgId: string,
  connectionId: string,
): Promise<GitlabConnectionConfigStored | undefined> {
  const [row] = await withOrgDbContext(orgId, (db) =>
    db
      .select({ config: connections.config })
      .from(connections)
      .where(gitlabRowWhere(orgId, connectionId))
      .limit(1),
  )
  return row ? gitlabConnectionConfigStoredSchema.parse(row.config) : undefined
}

/** A connection with its access token decrypted. */
export type GitlabConnection = GitlabConnectionConfigStored & {
  accessToken: string
}

export async function getGitlabConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GitlabConnection | undefined> {
  const config = await getGitlabConnectionConfig(orgId, connectionId)
  return (
    config && {
      ...config,
      accessToken: decryptConnectionSecret(config.accessTokenEnc, env),
    }
  )
}

/**
 * The connections of the organization whose token GitLab still accepts, the
 * oldest first, each with its access token still encrypted.
 */
export async function listInstalledGitlabConnections(
  orgId: string,
): Promise<Array<{ id: string; accessTokenEnc: string }>> {
  const rows = await withOrgDbContext(orgId, (db) =>
    db
      .select({ id: connections.id, config: connections.config })
      .from(connections)
      .where(
        and(
          eq(connections.orgId, orgId),
          eq(connections.type, CONNECTION_TYPE_GITLAB),
        ),
      )
      .orderBy(asc(connections.createdAt), asc(connections.id)),
  )
  return rows.flatMap(({ id, config }) => {
    const { status, accessTokenEnc } =
      gitlabConnectionConfigStoredSchema.parse(config)
    return status === "installed" ? [{ id, accessTokenEnc }] : []
  })
}

/**
 * Create a connection with a checked access token, or replace the token of
 * `connectionId` (a reconnect). A reconnect keeps the signing tokens.
 * Gives the connection id, or undefined for an unknown connection.
 */
export async function saveGitlabConnection(input: {
  orgId: string
  env: Env
  connectionId?: string | undefined
  accessToken: string
  tokenName: string
  tokenExpiresAt: string | null
}): Promise<string | undefined> {
  const token = {
    tokenName: input.tokenName,
    tokenExpiresAt: input.tokenExpiresAt,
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
          .where(gitlabRowWhere(input.orgId, connectionId))
          .returning()
      : db
          .insert(connections)
          .values({
            id: generateObjectId("con"),
            orgId: input.orgId,
            type: CONNECTION_TYPE_GITLAB,
            config: {
              ...token,
              signingTokensEnc: [],
            } satisfies GitlabConnectionConfigStored,
          })
          .returning(),
  )
  if (!row) return undefined
  await upsertConnectionDirectory(row)
  return row.id
}

/**
 * Add the signing token of one more webhook that the admin made in GitLab. A
 * connection keeps the newest 50: one for each project webhook of a team
 * without group webhooks. With `replace`, the earlier ones stop at once.
 */
export async function addGitlabSigningToken(input: {
  orgId: string
  connectionId: string
  env: Env
  signingToken: string
  replace?: boolean | undefined
}): Promise<boolean> {
  const signingTokenEnc = encryptConnectionSecret(input.signingToken, input.env)
  return withOrgDbContext(input.orgId, async (db) => {
    const where = gitlabRowWhere(input.orgId, input.connectionId)
    const [row] = await db
      .select({ config: connections.config })
      .from(connections)
      .where(where)
      .for("update")
    if (!row) return false
    const config = gitlabConnectionConfigStoredSchema.parse(row.config)
    const signingTokensEnc = [
      ...(input.replace ? [] : config.signingTokensEnc),
      signingTokenEnc,
    ].slice(-50)
    await db
      .update(connections)
      .set({ config: { ...config, signingTokensEnc }, updatedAt: new Date() })
      .where(where)
    return true
  })
}

/**
 * Mark the connection revoked after GitLab refused its token. The update
 * applies only while the row still has that token, so a reconnect that
 * saved a new token stays installed.
 */
export async function markGitlabConnectionRevoked(input: {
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
          gitlabRowWhere(input.orgId, input.connectionId),
          sql`${connections.config}->>'accessTokenEnc' = ${input.accessTokenEnc}`,
        ),
      ),
  )
}

export async function deleteGitlabConnection(
  orgId: string,
  connectionId: string,
): Promise<boolean> {
  const deleted = await withOrgDbContext(orgId, (db) =>
    db
      .delete(connections)
      .where(gitlabRowWhere(orgId, connectionId))
      .returning({ id: connections.id }),
  )
  if (deleted.length) await deleteConnectionDirectory(connectionId)
  return deleted.length > 0
}

/**
 * The webhook route knows only the connection id from its path. Read the
 * row through the directory, without an org context.
 */
export async function getGitlabWebhookTarget(
  connectionId: string,
  env: Env,
): Promise<{ orgId: string; signingTokens: string[] } | undefined> {
  const row = await loadConnectionViaDirectory(connectionId)
  if (row?.type !== CONNECTION_TYPE_GITLAB) return undefined
  const parsed = gitlabConnectionConfigStoredSchema.safeParse(row.config)
  if (!parsed.success) return undefined
  try {
    return {
      orgId: row.orgId,
      signingTokens: parsed.data.signingTokensEnc.map((token) =>
        decryptConnectionSecret(token, env),
      ),
    }
  } catch {
    // A secret that does not decrypt (a changed key) gets the same answer as
    // an unknown connection, and the sender cannot tell them apart.
    log.warn({
      step: "gitlab_webhook.decrypt",
      message: "A signing token of a GitLab connection does not decrypt",
      connectionId,
    })
    return undefined
  }
}
