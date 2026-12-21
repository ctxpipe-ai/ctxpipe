import pg from "pg"

import { ownerUrlForMigrate } from "../db/owner-migrate-url.js"

/** Run SQL as the table owner: the app role may not make a trigger. */
export async function asOwner(query: string): Promise<void> {
  const owner = new pg.Client({
    connectionString: ownerUrlForMigrate(process.env.DATABASE_URL ?? ""),
  })
  await owner.connect()
  try {
    await owner.query(query)
  } finally {
    await owner.end()
  }
}
