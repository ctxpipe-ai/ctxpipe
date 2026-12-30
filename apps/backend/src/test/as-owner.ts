import pg from "pg"

import { ownerUrlForMigrate } from "../db/owner-migrate-url.js"

/**
 * Run SQL as the table owner, and return its rows: the app role may not make a
 * trigger, and row-level security does not apply to the owner.
 */
export async function asOwner<Row extends pg.QueryResultRow>(
  query: string,
): Promise<Row[]> {
  const owner = new pg.Client({
    connectionString: ownerUrlForMigrate(process.env.DATABASE_URL ?? ""),
  })
  await owner.connect()
  try {
    return (await owner.query<Row>(query)).rows
  } finally {
    await owner.end()
  }
}
