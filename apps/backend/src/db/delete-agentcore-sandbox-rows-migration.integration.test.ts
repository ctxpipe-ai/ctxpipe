import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ownerUrlForMigrate } from "./owner-migrate-url.js"

const migrationsDir = fileURLToPath(
  new URL("../../migrations", import.meta.url),
)
const target = "20261222083826_delete_agentcore_sandbox_rows"
const database = `ctxpipe_test_agentcore_rows_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const migrations = readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

let admin: pg.Client
let db: pg.Client

async function apply(names: string[]) {
  for (const name of names) {
    const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8")
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.query(statement)
    }
  }
}

async function sandboxIds(): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT "id" FROM "workspace_sandbox_instances" ORDER BY "id"`,
  )
  return rows.map((row) => row.id)
}

describe("delete AgentCore sandbox rows migration (Postgres)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    const ownerUrl = new URL(ownerUrlForMigrate(process.env.DATABASE_URL))
    admin = new pg.Client({ connectionString: ownerUrl.toString() })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}"`)
    ownerUrl.pathname = `/${database}`
    db = new pg.Client({ connectionString: ownerUrl.toString() })
    // DROP DATABASE ... WITH (FORCE) in afterAll can end a socket that
    // db.end() has not closed yet. An "error" event with no listener throws.
    db.on("error", (error) => console.warn("Client error at teardown", error))
    await db.connect()
  }, 60_000)

  afterAll(async () => {
    await db?.end()
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin?.end()
  })

  it("deletes the agentcore and pool rows of each organization, keeps the others, and a second run is safe", async () => {
    await apply(migrations.filter((name) => name < target))
    for (const org of ["org_one", "org_two"]) {
      await db.query(
        `INSERT INTO "organizations" ("id", "name", "slug", "created_at") VALUES ($1, $1, $1, now())`,
        [org],
      )
      await db.query(
        `INSERT INTO "workspaces" ("id", "org_id", "slug", "display_name", "workspace_repository_url") VALUES ($1, $2, 'context', 'Context', 'https://example.test/context.git')`,
        [`ws_${org}`, org],
      )
      for (const [name, kind, provider] of [
        ["chat_agentcore", "chat", "agentcore"],
        ["chat_docker", "chat", "docker"],
        ["chat_nitro", "chat", "nitro"],
        ["ingest_agentcore", "ingest", "agentcore"],
        ["ingest_nitro", "ingest", "nitro"],
        ["pool", "pool", "agentcore"],
      ])
        await db.query(
          `INSERT INTO "workspace_sandbox_instances" ("id", "org_id", "workspace_id", "kind", "provider", "last_heartbeat_at") VALUES ($1, $2, $3, $4, $5, now())`,
          [`${org}_${name}`, org, `ws_${org}`, kind, provider],
        )
    }
    const kept = ["org_one", "org_two"].flatMap((org) => [
      `${org}_chat_docker`,
      `${org}_chat_nitro`,
      `${org}_ingest_nitro`,
    ])

    await apply([target])
    expect(await sandboxIds()).toEqual(kept)

    await apply([target])
    expect(await sandboxIds()).toEqual(kept)

    await apply(migrations.filter((name) => name > target))
  })
})
