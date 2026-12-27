import { randomUUID } from "node:crypto"

import { and, eq, sql } from "drizzle-orm"
import { z } from "zod"

import {
  assertNotInOrgDbContext,
  type Db,
  withOrgDbContext,
} from "../db/client.js"
import { type ConnectionType, connections } from "../db/schema/connections.js"
import { TOKEN_REQUEST_MAX_MS } from "../services/connectors/oauth/token-request.js"
import type { ConnectionRow } from "./connection-rows.js"

export type ConnectionTokens = {
  accessToken: string
  refreshToken: string | null
  accessTokenExpiresAt: string | null
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Refresh the OAuth tokens of one connection. The provider call runs with no
 * open transaction. The new tokens are saved only while the row still has the
 * tokens that this refresh used.
 *
 * Two workers can refresh at the same time. Each one then gets the tokens
 * that the row has at the end:
 * - Both calls succeed: the first save stays, and the second caller gets it.
 * - The provider accepts a refresh token only one time: the second call is
 *   refused, and that caller waits for the save of the first. The key
 *   `tokenRefreshes` of the config holds the start of each refresh that runs,
 *   so a refused caller with no other refresh beside it fails at once. A save
 *   of the tokens removes the key, because no config schema has it.
 */
export async function refreshConnectionTokens(input: {
  type: ConnectionType
  /** The product name, for the errors. */
  label: string
  orgId: string
  connectionId: string
  /** The tokens that the caller read. The refresh runs only for these. */
  expected: { accessToken: string; refreshToken: string }
  readTokens: (row: ConnectionRow) => {
    accessToken: string | null
    refreshToken: string | null
    accessTokenExpiresAt: string | null
  }
  /** The config of the row with the new tokens, encrypted. */
  withTokens: (
    row: ConnectionRow,
    tokens: ConnectionTokens,
  ) => Record<string, unknown>
  refresh: (refreshToken: string) => Promise<ConnectionTokens>
}): Promise<ConnectionTokens> {
  assertNotInOrgDbContext()
  const { type, label, orgId, connectionId, expected } = input
  const where = and(
    eq(connections.id, connectionId),
    eq(connections.orgId, orgId),
    eq(connections.type, type),
  )
  const read = async (tx: Db) => {
    const [row] = await tx.select().from(connections).where(where).limit(1)
    if (!row) throw new Error(`${label} connection not found`)
    const { accessToken, refreshToken, accessTokenExpiresAt } =
      input.readTokens(row)
    if (!accessToken)
      throw new Error(`${label} connection is missing OAuth credentials`)
    return {
      row,
      tokens: { accessToken, refreshToken, accessTokenExpiresAt },
      isExpected:
        accessToken === expected.accessToken &&
        refreshToken === expected.refreshToken,
    }
  }

  // Some writers of the config take the first lock, and others the row lock.
  // A save without both can undo their change.
  const lockRow = async (tx: Db) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`,
    )
    await tx.execute(
      sql`select 1 from ${connections} where ${where} for update`,
    )
  }

  const refreshId = randomUUID()
  const before = await withOrgDbContext(orgId, async (tx) => {
    const stored = await read(tx)
    if (stored.isExpected)
      await tx.execute(
        sql`update ${connections} set config = jsonb_set(config, '{tokenRefreshes}', coalesce(config->'tokenRefreshes', '{}'::jsonb) || ${JSON.stringify({ [refreshId]: Date.now() })}::jsonb) where ${where}`,
      )
    return stored
  })
  if (!before.isExpected) return before.tokens

  let refreshed: ConnectionTokens
  try {
    refreshed = await input.refresh(expected.refreshToken)
  } catch (error) {
    await withOrgDbContext(orgId, (tx) =>
      tx.execute(
        sql`update ${connections} set config = config #- array['tokenRefreshes', ${refreshId}::text] where ${where}`,
      ),
    )
    for (;;) {
      const stored = await withOrgDbContext(orgId, read).catch(() => null)
      if (stored && !stored.isExpected) return stored.tokens
      const others = z
        .record(z.string(), z.number())
        .catch({})
        .parse(stored?.row.config.tokenRefreshes)
      // The request of the other refresh has ended after `TOKEN_REQUEST_MAX_MS`.
      // An older mark is from a worker that saves now, or that stopped.
      if (
        !Object.values(others).some(
          (startedAt) => Date.now() - startedAt < 2 * TOKEN_REQUEST_MAX_MS,
        )
      )
        break
      await wait(200)
    }
    // A save that waits for a lock is before this caller in the queue of that
    // lock, so this read sees its tokens, however long it waited.
    const last = await withOrgDbContext(orgId, async (tx) => {
      await lockRow(tx)
      return read(tx)
    }).catch(() => null)
    if (last && !last.isExpected) return last.tokens
    throw error
  }
  const tokens: ConnectionTokens = {
    ...refreshed,
    refreshToken: refreshed.refreshToken ?? expected.refreshToken,
  }

  return withOrgDbContext(orgId, async (tx) => {
    await lockRow(tx)
    const current = await read(tx)
    if (!current.isExpected) return current.tokens
    const [updated] = await tx
      .update(connections)
      .set({
        config: input.withTokens(current.row, tokens),
        updatedAt: new Date(),
      })
      .where(where)
      .returning({ id: connections.id })
    if (!updated)
      throw new Error(`${label} connection was removed during token refresh`)
    return tokens
  })
}
