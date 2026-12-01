import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { parseEnv } from "node:util"

import { pgQuery, pins, root, serve, step } from "./shared.mjs"

const backend = createRequire(join(root, "apps/backend/package.json"))

// The database of the checks when DATABASE_URL is not set. The server and
// the user come from the DATABASE_URL of apps/backend/.env.local, else from
// the shared Postgres of the host with the defaults of scripts/worktree-db.sh
// (app role ctxpipe_app: the shard databases of a serial lane need it,
// lanes.mjs). In a linked worktree, the database is always the one of the
// worktree, `ctxpipe_<branch>`, also when .env.local was copied from the
// main checkout: the migrations prerequisite applies the migrations of the
// branch to it (ADR-014). In the main checkout, it is the database of
// .env.local, else `ctxpipe`. The name rule is a copy of the one in
// scripts/worktree-db.sh: when you change one, change the other.
export function databaseUrl(env = process.env, cwd = root) {
  if (env.DATABASE_URL) return env.DATABASE_URL
  let url = new URL("postgresql://localhost/ctxpipe")
  url.username = "ctxpipe_app"
  // The password of the shared app role on the host (scripts/db-migrate.sh).
  url.password = "ctxpipe"
  url.hostname = env.PGHOST || "localhost"
  url.port = env.PGPORT || env.CTXPIPE_POSTGRES_HOST_PORT || "5433"
  try {
    const { DATABASE_URL } = parseEnv(
      readFileSync(join(cwd, "apps/backend/.env.local"), "utf8"),
    )
    if (DATABASE_URL) url = new URL(DATABASE_URL)
  } catch {
    // No .env.local: a new worktree.
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  const [gitDir, commonDir] = git(
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
  ).split("\n")
  if (gitDir !== commonDir) {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_")
      .slice(0, 48)
    url.pathname = `/ctxpipe_${branch && branch !== "_" ? branch : "worktree"}`
  }
  return url.toString()
}

// Whether DATABASE_URL is the app role on a local Postgres: the rule of
// apps/backend/src/db/owner-migrate-url.ts, the only URLs that
// test-database.ts makes and migrates.
export const localAppRole = () => {
  const url = new URL(process.env.DATABASE_URL)
  return (
    url.username === "ctxpipe_app" &&
    ["localhost", "127.0.0.1", "postgres"].includes(url.hostname)
  )
}

// Makes the database of DATABASE_URL when it is missing, makes the app role
// when it is missing, and applies the pending migrations (`ensure` of
// apps/backend/src/db/test-database.ts). Once for each process: the migrate takes
// some seconds also when nothing is pending.
let ensured = false
export const ensureDatabase = () => {
  if (ensured) return
  step(
    process.execPath,
    [backend.resolve("tsx/cli"), "src/db/test-database.ts", "ensure"],
    "Migrate it by hand: pnpm db:migrate.",
    join(root, "apps/backend"),
  )
  ensured = true
}

// Runs `query`. For a local app-role URL, a missing database (3D000) or a
// failed login (28P01, 28000: on a new Postgres the app role is missing)
// makes the database and the role first. When no Postgres answers, the error
// names the command that starts the shared Postgres of the host.
const pgQueryOrEnsure = async (sql) => {
  try {
    return await pgQuery(sql)
  } catch (error) {
    if (["3D000", "28P01", "28000"].includes(error.code) && localAppRole()) {
      ensureDatabase()
      return pgQuery(sql)
    }
    if (error.code === "ECONNREFUSED" || error.errors?.[0]?.code === "ECONNREFUSED") {
      const { host } = new URL(process.env.DATABASE_URL)
      throw new Error(
        `No Postgres answers at ${host}. Start the shared Postgres of the host: pnpm dev:infra.`,
      )
    }
    throw error
  }
}

// The key of a check holds the pins file, not the running server, so a
// server of another version must fail here.
// When DATABASE_URL is not set, it sets it (databaseUrl), so that the
// checks of this run use the same database: the runner takes the variable
// from the process of this prerequisite (serve in shared.mjs). A missing
// database is made and migrated.
await serve(import.meta.url, async () => {
  process.env.DATABASE_URL = databaseUrl()
  const [server] = await pgQueryOrEnsure("SHOW server_version")
  // The installed extension wins over the default of the image: an old
  // volume can hold an older one.
  const [vector] = await pgQuery(
    "SELECT coalesce((SELECT extversion FROM pg_extension WHERE extname = 'vector'), (SELECT default_version FROM pg_available_extensions WHERE name = 'vector')) AS version",
  )
  // The collation decides text ORDER BY: macOS libc and the glibc of the
  // image sort differently.
  const [database] = await pgQuery(
    "SELECT datcollate, datctype, datcollversion FROM pg_database WHERE datname = current_database()",
  )
  const found = {
    serverVersion: server.server_version.split(" ")[0],
    pgvectorVersion: vector?.version,
    collate: database?.datcollate,
    ctype: database?.datctype,
    collationVersion: database?.datcollversion,
  }
  const wrong = Object.keys(found).filter(
    (name) => found[name] !== pins.postgres[name],
  )
  if (wrong.length)
    throw new Error(
      `Postgres differs from the pinned image (scripts/ci/service-pins.json): ${wrong.map((name) => `${name} ${found[name]}, not ${pins.postgres[name]}`).join("; ")}. Run: docker compose pull postgres && pnpm dev:infra, and make the database from the default template.`,
    )
})
