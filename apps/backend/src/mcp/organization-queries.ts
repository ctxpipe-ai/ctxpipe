import { lt, sql } from "drizzle-orm"

import { deploymentEnvironment } from "../../../../shared/deployment-environment.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { organizationMcpQueries } from "../db/schema/organization-mcp-queries.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"

/*
 * How many successful MCP queries of Workspace content each organization
 * makes, for the customer lists of the operator console (CTX-2167). A query
 * costs no write: each task adds its queries up in memory and writes the sums
 * once a minute, and once more when it stops. A task with no query sends no
 * SQL, so an idle database can pause. A crash loses at most one minute.
 */

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** The counts of one task. */
export class OrganizationQueryCounter {
  /** For each organization, the queries of each hour (its start in ms). */
  #counts = new Map<string, Map<number, number>>()
  #lastWrite: Promise<void> = Promise.resolve()
  #cleanedOn: number | undefined

  /** Counts one query of the organization. Only hosted production counts. */
  count(orgId: string): void {
    if (deploymentEnvironment(process.env) !== "production") return
    this.#add(orgId, Math.floor(Date.now() / HOUR_MS) * HOUR_MS, 1)
  }

  /** Writes the counts, after a write that still runs. It never rejects. */
  write(): Promise<void> {
    this.#lastWrite = this.#lastWrite.then(() => this.#write())
    return this.#lastWrite
  }

  #add(orgId: string, hour: number, queries: number): void {
    const hours = this.#counts.get(orgId) ?? new Map<number, number>()
    hours.set(hour, (hours.get(hour) ?? 0) + queries)
    this.#counts.set(orgId, hours)
  }

  async #write(): Promise<void> {
    if (this.#counts.size === 0) return
    const counts = this.#counts
    this.#counts = new Map()
    for (const [orgId, hours] of counts)
      try {
        await addQueries(orgId, hours)
      } catch (error) {
        // 23503: the foreign key. The organization was deleted.
        if (sqlState(error) === "23503") continue
        // The next write has them.
        for (const [hour, queries] of hours) this.#add(orgId, hour, queries)
        logFailure("the write failed", error)
      }
    void this.#deleteOldRows()
  }

  /**
   * Deletes the rows older than 35 days. The backend has no general scheduled
   * job, so the first write of a task on each day starts it. Row-level
   * security shows the rows of an organization only in its own context. Thus
   * this goes through each one, also one that asks no more, and no write waits
   * for it.
   */
  async #deleteOldRows(): Promise<void> {
    const today = Math.floor(Date.now() / DAY_MS)
    if (this.#cleanedOn === today) return
    this.#cleanedOn = today
    const oldest = new Date(Date.now() - 35 * DAY_MS)
    try {
      const orgs = await getSystemDb()
        .select({ id: organizations.id })
        .from(organizations)
      for (const { id } of orgs)
        await withOrgDbContext(id, (db) =>
          db
            .delete(organizationMcpQueries)
            .where(lt(organizationMcpQueries.hour, oldest)),
        )
    } catch (error) {
      this.#cleanedOn = undefined
      logFailure("the delete of the old rows failed", error)
    }
  }
}

async function addQueries(
  orgId: string,
  hours: Map<number, number>,
): Promise<void> {
  // One order of the rows in each task: two tasks that write the same hours at
  // the same time then wait for each other and do not deadlock.
  const rows = [...hours]
    .sort(([a], [b]) => a - b)
    .map(([hour, queries]) => ({ orgId, hour: new Date(hour), queries }))
  await withOrgDbContext(orgId, (db) =>
    db
      .insert(organizationMcpQueries)
      .values(rows)
      .onConflictDoUpdate({
        target: [organizationMcpQueries.orgId, organizationMcpQueries.hour],
        set: {
          queries: sql`${organizationMcpQueries.queries} + excluded.queries`,
        },
      }),
  )
}

function logFailure(what: string, error: unknown): void {
  log.error({
    step: "mcp.organization-queries",
    message: `MCP queries of each organization: ${what}. The next write tries again`,
    sqlState: sqlState(error),
  })
}

/** The counts of this task. `server.ts` writes them. */
export const organizationQueryCounter = new OrganizationQueryCounter()
