import pg from "pg"

import { ownerUrlForMigrate } from "../src/db/owner-migrate-url.js"
import { runMigrations } from "../src/db/run-migrations.js"

/**
 * A migrated database of its own for a test that changes each row of a table.
 * It also gets a role of its own, so that the shared ctxpipe_app is not
 * changed. `url` is the owner URL.
 */
export async function createIsolatedDatabase(
  name: string,
): Promise<{ url: string; drop: () => Promise<void> }> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  const suffix = `${name}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const database = `ctxpipe_test_${suffix}`
  const roleName = `ctxpipe_app_${suffix}`
  const url = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
  const admin = new pg.Client({ connectionString: url.toString() })
  await admin.connect()
  const drop = async () => {
    await admin.query(`drop database if exists "${database}" with (force)`)
    await admin.query(`drop role if exists "${roleName}"`)
    await admin.end()
  }
  try {
    await admin.query(`create database "${database}"`)
    url.pathname = `/${database}`
    await runMigrations({
      connectionString: url.toString(),
      appRolePassword: "role-password-1",
      roleName,
    })
  } catch (error) {
    await drop()
    throw error
  }
  return { url: url.toString(), drop }
}
