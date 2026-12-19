import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateObjectId } from "../lib/id.js"
import { ownerUrlForMigrate } from "./owner-migrate-url.js"

const __dirname = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(__dirname, "../../.env.local"), quiet: true })

const migrationsDir = join(__dirname, "../../migrations")
const tables = "20261219082735_account_classifications"
const target = "20261219082751_benchmark_organizations_backfill"
const database = `ctxpipe_test_bench_orgs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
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

/** The flagged organizations, with the transaction that last wrote each row. */
async function flagged() {
  const { rows } = await db.query<{ organization_id: string; xmin: string }>(
    `SELECT "organization_id", xmin::text FROM "organization_classifications"
     WHERE "benchmark" ORDER BY "organization_id"`,
  )
  return rows
}

describe("benchmark organizations backfill migration (Postgres)", () => {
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

  it("flags only the organizations of the eval hydrate, by id, and a second run writes no row", async () => {
    await apply(migrations.filter((name) => name < tables))
    // An organization of the app with a name and a slug like a benchmark's,
    // an id of Better Auth before the `org_` prefix, and the ids of the eval
    // hydrate (the knowledge evals and two OrgBench twins).
    const tenant = generateObjectId("org")
    const organizations = [
      [tenant, "orgbench-zulip", "Knowledge eval"],
      ["Xq7mR2pLk9vB4nT8wY3cZ6hJ1sD5fG0a", "acme", "Acme"],
      ["org_knowledge_eval", "knowledge-eval", "Knowledge eval"],
      ["org_orgbench_zulip", "orgbench-zulip-twin", "orgbench-zulip"],
      ["org_orgbench_pytest_dev_v1", "orgbench-pytest-dev-v1", "x"],
    ]
    for (const [id, slug, name] of organizations)
      await db.query(
        `INSERT INTO "organizations" ("id", "name", "slug", "created_at") VALUES ($1, $2, $3, now())`,
        [id, name, slug],
      )

    await apply([tables, target])
    const first = await flagged()
    expect(first.map((row) => row.organization_id)).toEqual([
      "org_knowledge_eval",
      "org_orgbench_pytest_dev_v1",
      "org_orgbench_zulip",
    ])

    await apply([target])
    expect(await flagged()).toEqual(first)
  })
})
