import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ownerUrlForMigrate } from "./owner-migrate-url.js"
import {
  dropTestDatabase,
  ensureTestDatabase,
  resetTestDatabase,
} from "./test-database.js"

const base = `ctxpipe_shard_test_${Date.now()}x${Math.random().toString(36).slice(2, 8)}`
// The pid of a process that has ended: a runner that a stop ended before
// its drop.
const ended = spawnSync(process.execPath, ["-e", ""]).pid
const urls: string[] = []

/** The app-role URL of the shard database `<base>_<pid>_<shard>`. */
function shardUrl(pid: number, shard: number): string {
  const url = new URL(process.env.DATABASE_URL ?? "")
  url.pathname = `/${base}_${pid}_${shard}`
  urls.push(url.toString())
  return url.toString()
}

/** Runs a query as the app role on a shard database. */
async function asApp<T extends pg.QueryResultRow>(url: string, sql: string) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query<T>(sql)).rows
  } finally {
    await client.end()
  }
}

/** Runs a query as the owner on `database` (default `postgres`) of the server of `url`. */
async function asOwner<T extends pg.QueryResultRow>(
  url: string,
  sql: string,
  values: unknown[] = [],
  database = "postgres",
) {
  const owner = new URL(ownerUrlForMigrate(url))
  owner.pathname = `/${database}`
  const client = new pg.Client({ connectionString: owner.toString() })
  await client.connect()
  try {
    return (await client.query<T>(sql, values)).rows
  } finally {
    await client.end()
  }
}

const prerequisites = fileURLToPath(
  new URL("../../../../scripts/checks/prerequisites.mjs", import.meta.url),
)

describe("the database of a test shard (Postgres)", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  })

  afterAll(async () => {
    for (const url of urls) await dropTestDatabase(url)
  })

  it("is new and migrated after each reset, and the app role can use it", async () => {
    const url = shardUrl(process.pid, 1)
    await resetTestDatabase(url)
    await asApp(
      url,
      `INSERT INTO organizations (id, name, slug, created_at) VALUES ('org_${base}', 'Shard', '${base}', now())`,
    )
    expect(
      await asApp(
        url,
        "SELECT to_regclass('openworkflow.workflow_runs')::text AS runs",
      ),
    ).toEqual([{ runs: "openworkflow.workflow_runs" }])

    await resetTestDatabase(url)
    expect(
      await asApp<{ n: number }>(
        url,
        "SELECT count(*)::int AS n FROM organizations",
      ),
    ).toEqual([{ n: 0 }])
  })

  it("drops the shard databases of an ended runner, and keeps those of a running one", async () => {
    const other = shardUrl(process.pid, 2)
    const left = shardUrl(ended, 1)
    await resetTestDatabase(other)
    await resetTestDatabase(left)

    await resetTestDatabase(shardUrl(process.pid, 3))
    await expect(asApp(left, "SELECT 1")).rejects.toThrow(/does not exist/)
    expect(await asApp(other, "SELECT 1 AS one")).toEqual([{ one: 1 }])
  })

  it("is gone after a drop", async () => {
    const url = shardUrl(process.pid, 4)
    await resetTestDatabase(url)
    await dropTestDatabase(url)
    await expect(asApp(url, "SELECT 1")).rejects.toThrow(/does not exist/)
    // A second drop of a database that is not there passes.
    await dropTestDatabase(url)
  })

  it("refuses a URL that is not the local app role", async () => {
    const owner = new URL(shardUrl(process.pid, 5))
    owner.username = "ctxpipe"
    await expect(resetTestDatabase(owner.toString())).rejects.toThrow(
      /local Postgres/,
    )
  })

  it("the postgres and migrations prerequisites of the checks make and migrate a missing database", async () => {
    const url = shardUrl(process.pid, 6)
    const result = spawnSync(
      process.execPath,
      [prerequisites, "postgres", "migrations"],
      { encoding: "utf8", env: { ...process.env, DATABASE_URL: url } },
    )
    expect(result.stdout, result.stderr).toBe(
      "ready postgres\nready migrations\n",
    )
    expect(
      await asApp(url, "SELECT to_regclass('public.workspaces')::text AS t"),
    ).toEqual([{ t: "workspaces" }])
  })

  it("ensure does not set the password of an app role that exists", async () => {
    // Other checkouts on the host share the role. Each ALTER ROLE ... PASSWORD
    // stores a new SCRAM salt, so an equal hash shows that none ran.
    const hash = () =>
      asOwner<{ rolpassword: string }>(
        process.env.DATABASE_URL ?? "",
        "SELECT rolpassword FROM pg_authid WHERE rolname = $1",
        [decodeURIComponent(new URL(process.env.DATABASE_URL ?? "").username)],
      )
    const before = await hash()
    await ensureTestDatabase(shardUrl(process.pid, 8))
    expect(await hash()).toEqual(before)
  })

  it("the migrations prerequisite applies a migration that a database behind the checkout does not have", async () => {
    const url = shardUrl(process.pid, 9)
    const name = decodeURIComponent(new URL(url).pathname.slice(1))
    const folder = fileURLToPath(new URL("../../migrations", import.meta.url))
    const all = readdirSync(folder)
      .filter((entry) => /^\d/.test(entry))
      .sort()
    const behind = mkdtempSync(join(tmpdir(), "migrations-behind-"))
    try {
      for (const entry of all.slice(0, -1))
        cpSync(join(folder, entry), join(behind, entry), { recursive: true })
      await asOwner(url, `CREATE DATABASE "${name}"`)
      // Only the Drizzle step: the backfills and grants of runMigrations
      // expect the newest schema.
      const pool = new pg.Pool({ connectionString: ownerUrlForMigrate(url) })
      try {
        await migrate(drizzle({ client: pool }), { migrationsFolder: behind })
      } finally {
        await pool.end()
      }
    } finally {
      rmSync(behind, { recursive: true, force: true })
    }
    const applied = async () =>
      (
        await asOwner<{ n: number }>(
          url,
          "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
          [],
          name,
        )
      )[0]?.n
    expect(await applied()).toBe(all.length - 1)
    const result = spawnSync(process.execPath, [prerequisites, "migrations"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: url },
    })
    expect(result.stdout, result.stderr).toBe("ready migrations\n")
    expect(await applied()).toBe(all.length)
  })

  it("keeps the data of a database that is there on ensure", async () => {
    const url = shardUrl(process.pid, 7)
    await ensureTestDatabase(url)
    await asApp(
      url,
      `INSERT INTO organizations (id, name, slug, created_at) VALUES ('org_${base}', 'Kept', '${base}', now())`,
    )
    await ensureTestDatabase(url)
    expect(
      await asApp<{ n: number }>(
        url,
        "SELECT count(*)::int AS n FROM organizations",
      ),
    ).toEqual([{ n: 1 }])
  })
})
