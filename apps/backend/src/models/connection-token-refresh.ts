import { and, eq, sql } from "drizzle-orm"

import {
  assertNotInOrgDbContext,
  type Db,
  withOrgDbContext,
} from "../db/client.js"
import { type ConnectionType, connections } from "../db/schema/connections.js"
import { upsertConnectionDirectory } from "./connection-directory.js"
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
 *   refused, and that caller waits a short time for the save of the first.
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
  refresh: (refreshToken: string) => Promise<{
    accessToken: string
    refreshToken: string | null
    accessTokenExpiresAt?: string | null
  }>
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

  const before = await withOrgDbContext(orgId, read)
  if (!before.isExpected) return before.tokens

  let refreshed: Awaited<ReturnType<typeof input.refresh>>
  try {
    refreshed = await input.refresh(expected.refreshToken)
  } catch (error) {
    // The caller that used the token first saves it within this time.
    const deadline = Date.now() + 2_000
    for (;;) {
      const stored = await withOrgDbContext(orgId, read).catch(() => null)
      if (stored && !stored.isExpected) return stored.tokens
      if (!stored || Date.now() >= deadline) throw error
      await wait(200)
    }
  }
  const tokens: ConnectionTokens = {
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? expected.refreshToken,
    accessTokenExpiresAt: refreshed.accessTokenExpiresAt ?? null,
  }

  const result = await withOrgDbContext(orgId, async (tx) => {
    // Some writers of the config take the first lock, and others the row lock.
    // A save without both can undo their change.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`,
    )
    await tx.execute(
      sql`select 1 from ${connections} where ${where} for update`,
    )
    const current = await read(tx)
    if (!current.isExpected) return { tokens: current.tokens, saved: null }
    const config = input.withTokens(current.row, tokens)
    const [updated] = await tx
      .update(connections)
      .set({ config, updatedAt: new Date() })
      .where(where)
      .returning({ id: connections.id })
    if (!updated)
      throw new Error(`${label} connection was removed during token refresh`)
    return { tokens, saved: { ...current.row, config } }
  })
  if (result.saved) await upsertConnectionDirectory(result.saved)
  return result.tokens
}
