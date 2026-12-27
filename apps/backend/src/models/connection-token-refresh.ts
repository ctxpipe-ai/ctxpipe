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
 *   `tokenRefreshes` of the config holds a mark for each refresh that runs. A
 *   refresh renews its mark until it ends, so a mark that gets old is from a
 *   worker that stopped. The caller waits only while another mark is there,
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
  // It changes only a mark that is there: the save removes it.
  const renewal = setInterval(() => {
    withOrgDbContext(orgId, (tx) =>
      tx.execute(
        sql`update ${connections} set config = jsonb_set(config, array['tokenRefreshes', ${refreshId}::text], ${JSON.stringify(Date.now())}::jsonb) where ${where} and config #> array['tokenRefreshes', ${refreshId}::text] is not null`,
      ),
    ).catch(() => {
      // The next renewal is in 10 seconds. A live refresh also ends its request
      // and asks for the save lock in less than the 2 minutes of a mark: its
      // request has a limit of 30 seconds, and so has each wait for a database
      // connection, one before the request and one after it.
    })
  }, 10_000)

  try {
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
        const others = z
          .record(z.string(), z.number())
          .catch({})
          .parse(stored.row.config.tokenRefreshes)
        if (
          !Object.values(others).some(
            (renewedAt) => Date.now() - renewedAt < 120_000,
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
      })
      if (!last.isExpected) return last.tokens
      throw error
    }
    const tokens: ConnectionTokens = {
      ...refreshed,
      refreshToken: refreshed.refreshToken ?? expected.refreshToken,
    }

    return await withOrgDbContext(orgId, async (tx) => {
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
  } finally {
    clearInterval(renewal)
  }
}
