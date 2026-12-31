import { setTokenUtil } from "better-auth/oauth2"
import { and, eq, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { accounts } from "../db/schema/auth.js"
import { pendingAccounts } from "../db/schema/pending_accounts.js"
import { log } from "../observability/logger.js"
import { getAuth } from "./config.js"

/**
 * Encrypts the access and refresh tokens of the sign-in providers that an
 * older release stored as plain text (CTX-2476). The server runs it on a timer
 * and not in migrate: the hosted migrate job has no AUTH_SECRET. A later run
 * finds what an old task stored during a rolling deploy, and what a failed run
 * left. When no plain text is left, a run changes nothing.
 */
export async function encryptStoredProviderTokens(): Promise<void> {
  try {
    const context = await getAuth().$context
    const db = getSystemDb()
    let encrypted = 0
    for (const table of [accounts, pendingAccounts]) {
      for (const column of ["accessToken", "refreshToken"] as const) {
        // The forms that Better Auth stores: hex, and its envelope with a key
        // version. The nonce and the tag alone are 80 hex characters, so a
        // shorter hex string is an old GitHub token.
        const rows = await db
          .select({ id: table.id, token: table[column] })
          .from(table)
          .where(
            sql`${table[column]} <> '' and ${table[column]} !~ '^(\\$ba\\$.*|([0-9a-f]{2}){41,})$'`,
          )
        for (const { id, token } of rows) {
          if (!token) continue
          const { rowCount } = await db
            .update(table)
            .set({
              [column]: await setTokenUtil(token, context as never),
              // The newest linked account is the one that the app uses.
              updatedAt: sql`${table.updatedAt}`,
            })
            // A sign-in can store a new token at the same time.
            .where(and(eq(table.id, id), eq(table[column], token)))
          encrypted += rowCount ?? 0
        }
      }
    }
    if (encrypted > 0)
      log.info({
        step: "auth.encrypt-stored-tokens",
        message: "Encrypted the stored tokens of sign-in providers",
        encrypted,
      })
  } catch {
    // No error text: a database error names its parameters, here a token.
    log.error({
      step: "auth.encrypt-stored-tokens",
      message:
        "Could not encrypt all stored tokens of sign-in providers. The next run tries again.",
    })
  }
}
