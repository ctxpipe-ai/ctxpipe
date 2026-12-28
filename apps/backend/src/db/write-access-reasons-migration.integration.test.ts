import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  WRITE_STATUS_REASONS,
  writeAccessFix,
} from "../domain/workspaces/write-status.js"
import { ownerUrlForMigrate } from "./owner-migrate-url.js"

const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../.env.local"), quiet: true })

const migrationsDir = join(__dirname, "../../migrations")
const target = "20261227135701_write_access_reason_texts"
const database = `ctxpipe_test_reasons_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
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

describe("write access reasons migration (Postgres)", () => {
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

  it("gives each Workspace with an old text the text that has a fix, and a second run writes no row", async () => {
    await apply(migrations.filter((name) => name < target))
    await db.query(
      `INSERT INTO "organizations" ("id", "name", "slug", "created_at") VALUES ('org_reasons', 'Acme', 'acme-reasons', now())`,
    )
    const stored = {
      ws_denied:
        "The GitHub App cannot write to this repository. Grant Contents: write so ctxpipe can push a conversation branch.",
      ws_failed:
        "ctxpipe could not check write access because GitHub returned an error or a rate limit. Check again later.",
      ws_missing:
        "This repository is not in the GitHub App installation. An installation owner or admin must add it, then refresh.",
      ws_protected: WRITE_STATUS_REASONS.protectedBranch,
    }
    for (const [id, reason] of Object.entries(stored))
      await db.query(
        `INSERT INTO "workspaces" ("id", "org_id", "slug", "display_name", "workspace_repository_url", "write_status", "read_only_reason")
         VALUES ($1, 'org_reasons', $1, $1, 'https://github.com/acme/' || $1, 'read_only', $2)`,
        [id, reason],
      )
    const rows = async () =>
      (
        await db.query<{ id: string; reason: string; xmin: string }>(
          `SELECT "id", "read_only_reason" AS reason, xmin::text FROM "workspaces" ORDER BY "id"`,
        )
      ).rows

    await apply([target])
    const first = await rows()
    expect(
      first.map(({ id, reason }) => [id, reason, writeAccessFix(reason)]),
    ).toEqual([
      ["ws_denied", WRITE_STATUS_REASONS.contentsWriteDenied, "github_access"],
      ["ws_failed", WRITE_STATUS_REASONS.checkFailed, "check_again"],
      ["ws_missing", WRITE_STATUS_REASONS.notInInstallation, "github_access"],
      ["ws_protected", WRITE_STATUS_REASONS.protectedBranch, null],
    ])

    await apply([target])
    expect(await rows()).toEqual(first)
  }, 120_000)
})
