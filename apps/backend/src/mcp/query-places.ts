import { lt, sql } from "drizzle-orm"

import { deploymentEnvironment } from "../../../../shared/deployment-environment.js"
import { placeFromHeaders } from "../auth/last-sign-in.js"
import { getSystemDb } from "../db/client.js"
import { mcpQueryPlaces as table } from "../db/schema/mcp_query_places.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"

/*
 * Where the successful MCP queries of Workspace content come from, for the
 * map of the operator console (CTX-2167). A query costs no write: each task
 * adds its queries up in memory and writes the sums once a minute, and once
 * more when it stops. A task with no query writes nothing, and a crash loses
 * at most one minute. A hosted MCP client calls from its provider's servers,
 * so its place is the provider's data center, not the user's. Thus never take
 * a user's place from an MCP call.
 */

const WRITE_INTERVAL_MS = 60_000
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const KEEP_DAYS = 35
/** The most places in memory. A query above it counts with no place. */
const MAX_PLACES = 1_000

type Row = typeof table.$inferInsert

/** The hour and the place of a row. A missing part and null give the same key. */
function key({ hour, country, city, latitude, longitude }: Row): string {
  return JSON.stringify([hour, country, city, latitude, longitude])
}

/** The counts of one task. */
export class McpQueryPlaces {
  #counts = new Map<string, Row>()
  #lastWrite: Promise<void> = Promise.resolve()
  #cleanedOn: number | undefined

  /** Counts one query at the place that Cloudflare's headers give. Only hosted production counts. */
  count(headers: Headers): void {
    if (deploymentEnvironment(process.env) !== "production") return
    const hour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS)
    this.#add({ hour, ...placeFromHeaders(headers), queries: 1 })
  }

  /** Writes the counts, after a write that still runs. It never rejects. */
  write(): Promise<void> {
    this.#lastWrite = this.#lastWrite.then(() => this.#write())
    return this.#lastWrite
  }

  #add(row: Row): void {
    const full = this.#counts.size >= MAX_PLACES && !this.#counts.has(key(row))
    const kept = full ? { hour: row.hour, queries: row.queries } : { ...row }
    const known = this.#counts.get(key(kept))
    if (known) known.queries += kept.queries
    else this.#counts.set(key(kept), kept)
  }

  async #write(): Promise<void> {
    if (this.#counts.size === 0) return
    // One order of the rows in each task: two tasks that write the same
    // places at the same time then wait for each other and do not deadlock.
    const rows = [...this.#counts]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, row]) => row)
    this.#counts = new Map()
    try {
      // The backend has no general scheduled job, so the first write of a task
      // on each day deletes the old rows.
      const today = Math.floor(Date.now() / DAY_MS)
      if (this.#cleanedOn !== today) {
        await getSystemDb()
          .delete(table)
          .where(lt(table.hour, new Date(Date.now() - KEEP_DAYS * DAY_MS)))
        this.#cleanedOn = today
      }
      await getSystemDb()
        .insert(table)
        .values(rows)
        .onConflictDoUpdate({
          target: [
            table.hour,
            table.country,
            table.city,
            table.latitude,
            table.longitude,
          ],
          set: { queries: sql`${table.queries} + excluded.queries` },
        })
    } catch (error) {
      // The next write has them. The log names no place.
      for (const row of rows) this.#add(row)
      log.error({
        step: "mcp.query-places",
        message: "MCP query places: the write failed",
        sqlState: sqlState(error),
      })
    }
  }
}

/** The counts of this task. */
export const mcpQueryPlaces = new McpQueryPlaces()

/** Writes the counts each minute. The timer does not keep the process alive. */
export function startMcpQueryPlaces(): void {
  setInterval(() => void mcpQueryPlaces.write(), WRITE_INTERVAL_MS).unref()
}
