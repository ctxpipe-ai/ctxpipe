import { fileURLToPath } from "node:url"

import pg from "pg"

import { flushEvlog, initEvlog, log } from "../observability/logger.js"
import { ownerUrlForMigrate } from "./owner-migrate-url.js"
import { runMigrations } from "./run-migrations.js"

/*
 * The database of one shard of a serial test lane (scripts/checks/lanes.mjs).
 * The check runner gives each shard its own database, as CI gives each shard
 * job its own Postgres. The shard databases are on the local Postgres of the
 * app role, as the database of a linked worktree (scripts/worktree-db.sh).
 * The name of a shard database is `<base>_<pid>_<shard>`: the pid of the
 * runner process keeps two runs on one checkout apart.
 *
 * The `postgres` prerequisite of the checks (scripts/checks/prerequisites.mjs)
 * uses `ensure` for the database of a checkout: it makes the database when it
 * is missing, and applies the migrations.
 *
 * CLI, with DATABASE_URL set to the app-role URL of the database:
 *   tsx src/db/test-database.ts reset
 *   tsx src/db/test-database.ts drop
 *   tsx src/db/test-database.ts ensure
 */

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * Runs `work` with a client of the owner on the `postgres` database, and
 * gives it the name of the database of `appUrl`.
 */
async function onServer(
  appUrl: string,
  work: (client: pg.Client, name: string) => Promise<unknown>,
) {
  const owner = new URL(ownerUrlForMigrate(appUrl))
  // The rewrite to the owner is only for a local app role, so this guard
  // keeps the drop away from a hosted database.
  if (owner.toString() === new URL(appUrl).toString())
    throw new Error(
      "A test database must be on a local Postgres, with the URL of the app role ctxpipe_app.",
    )
  const name = decodeURIComponent(owner.pathname.slice(1))
  owner.pathname = "/postgres"
  const client = new pg.Client({ connectionString: owner.toString() })
  await client.connect()
  try {
    await work(client, name)
  } finally {
    await client.end()
  }
}

// WITH (FORCE) ends the sessions that a stopped run left.
const drop = (client: pg.Client, name: string) =>
  client.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`)

/** Whether the process `pid` runs on this host. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Drops the database of `appUrl` if it is there. */
export async function dropTestDatabase(appUrl: string): Promise<void> {
  await onServer(appUrl, drop)
}

/**
 * Makes the database of `appUrl` new, from the default template, and applies
 * the migrations of this checkout as the owner. The app role must exist:
 * migrate changes no password of it. When the name has the shape
 * `<base>_<pid>_<shard>`, it first drops each database `<base>_<pid>_<n>` of
 * a runner process that does not run now: a run that was stopped before its
 * drop left it.
 */
export async function resetTestDatabase(appUrl: string): Promise<void> {
  await onServer(appUrl, async (client, name) => {
    const base = /^(.+)_\d+_\d+$/.exec(name)?.[1]
    if (base) {
      const { rows } = await client.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
        [`${base}_`],
      )
      for (const { datname } of rows) {
        const pid = /^(\d+)_\d+$/.exec(datname.slice(base.length + 1))?.[1]
        if (pid && !running(Number(pid))) await drop(client, datname)
      }
    }
    await drop(client, name)
    await client.query(`CREATE DATABASE ${quote(name)}`)
  })
  await runMigrations({
    connectionString: ownerUrlForMigrate(appUrl),
    appRolePassword: undefined,
  })
}

/**
 * Makes the database of `appUrl` when it is missing, from the default
 * template, and applies the migrations of this checkout as the owner. It
 * keeps the data of a database that is there. When the app role does not
 * exist (a new Postgres), the migration makes it with the password of
 * `appUrl`. It never changes the password of a role that exists: other
 * checkouts on the host share that role.
 */
export async function ensureTestDatabase(appUrl: string): Promise<void> {
  let appRolePassword: string | undefined
  await onServer(appUrl, async (client, name) => {
    const role = await client.query(
      "SELECT 1 FROM pg_roles WHERE rolname = $1",
      [decodeURIComponent(new URL(appUrl).username)],
    )
    if (!role.rows.length)
      appRolePassword =
        decodeURIComponent(new URL(appUrl).password) || undefined
    const { rows } = await client.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    )
    // A parallel run can make the same database first (42P04).
    if (!rows.length)
      await client
        .query(`CREATE DATABASE ${quote(name)}`)
        .catch((error: { code?: string }) => {
          if (error.code !== "42P04") throw error
        })
  })
  await runMigrations({
    connectionString: ownerUrlForMigrate(appUrl),
    appRolePassword,
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    initEvlog()
  } catch {
    // The check runner can give no app env (AUTH_SECRET). Logs then keep
    // the evlog defaults.
  }
  const [command] = process.argv.slice(2)
  const url = process.env.DATABASE_URL
  let exitCode = 0
  try {
    if (!url) throw new Error("DATABASE_URL is required")
    if (command === "reset") await resetTestDatabase(url)
    else if (command === "drop") await dropTestDatabase(url)
    else if (command === "ensure") await ensureTestDatabase(url)
    else throw new Error("Usage: test-database.ts reset|drop|ensure")
  } catch (error) {
    exitCode = 1
    log.error({
      step: "test-database",
      message: `[test-database] ${command ?? ""} failed`,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  await flushEvlog()
  process.exit(exitCode)
}
