import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"

import { and, eq, sql } from "drizzle-orm"
import { z } from "zod"

import {
  assertNotInOrgDbContext,
  type Db,
  withOrgDbContext,
} from "../db/client.js"
import { type ConnectionType, connections } from "../db/schema/connections.js"
import type { ConnectionRow } from "./connection-rows.js"

export type ConnectionTokens = {
  accessToken: string
  refreshToken: string | null
  accessTokenExpiresAt: string | null
}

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
    // The lock first, so that the wait for it does not make the mark old.
    await lockRow(tx)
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
      // An error of the database goes to the caller: it is no revocation.
      const stored = await withOrgDbContext(orgId, read)
      if (!stored.isExpected) return stored.tokens
      const ages = Object.values(
        z
          .record(z.string(), z.number())
          .catch({})
          .parse(stored.row.config.tokenRefreshes),
      ).map((startedAt) => Date.now() - startedAt)
      if (ages.some((age) => age < 60_000)) {
        await wait(200)
        continue
      }
      // Nobody can tell a slow refresh from a worker that stopped. So this
      // is not the refusal of the provider, which marks the row as revoked.
      // After an hour, the other worker did stop.
      if (ages.some((age) => age < 3_600_000))
        throw new Error(
          `Another refresh of the ${label} connection did not end. Try again later.`,
        )
      throw error
    }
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
