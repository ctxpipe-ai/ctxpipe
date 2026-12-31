import { eq, inArray, sql } from "drizzle-orm"

import { parseEnv } from "../config/env.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import {
  CONNECTION_TYPE_FORGE,
  CONNECTION_TYPE_NOTION,
  connections,
} from "../db/schema/connections.js"
import {
  encryptForgeSecrets,
  migrateLegacyNotionTokensForDb,
} from "../lib/connection-config.js"
import { log } from "../observability/logger.js"

/**
 * Encrypts the Confluence (Forge) secrets and the Notion tokens that an older
 * release stored as plain text, and clears the step results of
 * `forge-provision` that hold a copy (CTX-2518). The server runs it on a timer,
 * for the reasons of `encryptStoredProviderTokens`. When no plain text is left,
 * a run changes nothing.
 */
export async function encryptStoredConnectionSecrets(): Promise<void> {
  const env = parseEnv(process.env)
  let encrypted = 0
  let failed = 0
  try {
    // Not from `connection_directory`: a write updates it apart from the
    // connection, so it can miss one.
    const orgs = await getSystemDb()
      .select({ id: organizations.id })
      .from(organizations)
    for (const org of orgs) {
      try {
        encrypted += await withOrgDbContext(org.id, async (db) => {
          // The lock keeps a token that a webhook saves at the same time.
          const rows = await db
            .select({
              id: connections.id,
              type: connections.type,
              config: connections.config,
            })
            .from(connections)
            .where(
              inArray(connections.type, [
                CONNECTION_TYPE_FORGE,
                CONNECTION_TYPE_NOTION,
              ]),
            )
            .for("update")
          let changed = 0
          for (const { id, type, config } of rows) {
            const next =
              type === CONNECTION_TYPE_NOTION
                ? (migrateLegacyNotionTokensForDb(config, env) ?? config)
                : encryptForgeSecrets(config, env, "stored")
            if (next === config) continue
            await db
              .update(connections)
              .set({ config: next })
              .where(eq(connections.id, id))
            changed += 1
          }
          return changed
        })
      } catch {
        failed += 1
      }
    }
    // The step has a new name and stores no secret now, so no run reads these.
    const cleared = await getSystemDb().execute(sql`
      update openworkflow.step_attempts as attempt
      set output = null
      from openworkflow.workflow_runs as run
      where run.workflow_name = 'forge-provision'
        and attempt.namespace_id = run.namespace_id
        and attempt.workflow_run_id = run.id
        and attempt.step_name = 'load-connection'
        and attempt.output is not null
    `)
    if (encrypted > 0 || cleared.rowCount)
      log.info({
        step: "connections.encrypt-stored-secrets",
        message: "Encrypted the stored plain-text secrets of connections",
        encrypted,
        clearedStepResults: cleared.rowCount ?? 0,
      })
  } catch {
    failed += 1
  }
  // No error text: a database error names its parameters, here a config.
  if (failed > 0)
    log.error({
      step: "connections.encrypt-stored-secrets",
      message:
        "Could not encrypt all stored secrets of connections. The next run tries again.",
      failed,
    })
}
