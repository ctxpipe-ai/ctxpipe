import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, expect, it } from "vitest"

import { withOrgIdContext } from "../auth/withAuth.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { oauthResources, organizations, users } from "../db/schema/auth.js"
import { sandboxLocks } from "../db/schema/sandbox-locks.js"
import {
  listConversationSyncs,
  listConversationTurnChanges,
  saveConversationSync,
  saveConversationTurnChanges,
} from "../models/conversation-turn-changes.js"
import { deleteWorkspace } from "../models/workspaces.js"
import { asOwner } from "../test/as-owner.js"
import { leaseKey } from "./workspaces/merge-lease.js"

const here = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(here, "../../.env.local"), quiet: true })

/*
 * The delete of a Workspace keeps no row that names it. The test reads the
 * tables from the database: a new table that names an organization or a
 * Workspace, or that hangs on such a table, gets a row here with no change of
 * the test. The test then fails until the delete covers the table.
 */

type Column = {
  table: string
  name: string
  type: string
  required: boolean
  /** The table of its foreign key. */
  parent: string | null
}

let columns: Column[]
const userId = `user_${randomUUID()}`
/** An OAuth resource belongs to no organization. */
const resourceId = `resource_${randomUUID()}`
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required")
  initDb(url)
  columns = await asOwner<Column>(`
    select c.relname as "table", a.attname as name,
      format_type(a.atttypid, a.atttypmod) as type,
      a.attnotnull and not a.atthasdef and a.attidentity = '' as required,
      p.relname as parent
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid and c.relkind = 'r'
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    left join pg_constraint f on f.conrelid = c.oid and f.contype = 'f'
      and a.attnum = any(f.conkey)
    left join pg_class p on p.oid = f.confrelid
    where a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`)
  await getSystemDb()
    .insert(users)
    .values({
      id: userId,
      name: "Purge",
      email: `${userId}@example.com`,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  await getSystemDb().insert(oauthResources).values({
    id: resourceId,
    identifier: resourceId,
    name: resourceId,
  })
})

afterAll(async () => {
  await getSystemDb().delete(users).where(eq(users.id, userId))
  await getSystemDb()
    .delete(oauthResources)
    .where(eq(oauthResources.id, resourceId))
  await closeDb()
})

/** `reference_id` is an organization or a user in the tables of Better Auth. */
const namesOrg = (name: string) =>
  /(^|_)(org|organization|reference)_id$/.test(name)
/** Not the id of a workspace at Linear or Notion. */
const namesWorkspace = (name: string) =>
  /(^|_)workspace_id$/.test(name) && !/^(linear|notion)_/.test(name)

/** The tables that hold rows of an organization, found from the schema. */
function orgTables(): string[] {
  const owned = new Set<string>()
  for (let size = -1; size !== owned.size;) {
    size = owned.size
    for (const { table, name, parent } of columns)
      if (
        namesOrg(name) ||
        namesWorkspace(name) ||
        parent === "organizations" ||
        (parent && owned.has(parent))
      )
        owned.add(table)
  }
  return [...owned]
}

/** An organization with a row in each table. */
async function seedOrg() {
  const mark = randomUUID().replaceAll("-", "")
  const orgId = `org_${mark}`
  await getSystemDb()
    .insert(organizations)
    .values({ id: orgId, name: mark, slug: mark, createdAt: new Date() })

  // A column whose value the schema or the delete limits.
  const fixed: Record<string, string> = {
    "apikeys.config_id": "'organization'",
    "oauth_client_resources.resource_id": quote(resourceId),
    "workspace_sandbox_git_tokens.minted_at": "'2026-01-01'",
    "workspaces.slug": quote(mark),
  }
  const tables = orgTables()
  const added = new Set<string>()
  const statements: string[] = []
  const add = (table: string) => {
    if (added.has(table)) return
    added.add(table)
    const values = new Map<string, string>()
    for (const column of columns.filter((c) => c.table === table)) {
      const { name, type, parent } = column
      const known = fixed[`${table}.${name}`]
      if (known) values.set(name, known)
      else if (namesOrg(name) || parent === "organizations")
        values.set(name, quote(orgId))
      else if (parent === "users") values.set(name, quote(userId))
      else if (parent && parent !== table && tables.includes(parent)) {
        add(parent)
        values.set(name, quote(`${parent}_${mark}`))
      } else if (namesWorkspace(name)) {
        add("workspaces")
        values.set(name, quote(`workspaces_${mark}`))
      } else if (column.required) values.set(name, sample(table, type, mark))
    }
    statements.push(
      `insert into "${table}" (${[...values.keys()].map((name) => `"${name}"`).join(", ")}) values (${[...values.values()].join(", ")})`,
    )
  }
  for (const table of tables) add(table)
  for (const statement of statements)
    await asOwner(statement).catch((error: unknown) => {
      throw new Error(`The seed needs a value in \`fixed\`: ${statement}`, {
        cause: error,
      })
    })
  return { orgId, mark }
}

function sample(table: string, type: string, mark: string): string {
  if (type === "text") return quote(`${table}_${mark}`)
  if (type === "jsonb") return `'{}'`
  if (type === "boolean") return "false"
  if (type.startsWith("timestamp") || type === "date") return "now()"
  if (type.endsWith("[]")) return `'{}'`
  return "1"
}

/** Each row that names the organization, by table. */
async function rowsOf(mark: string): Promise<Record<string, string[]>> {
  const tables = await asOwner<{ name: string }>(`
    select format('%I.%I', schemaname, tablename) as name from pg_tables
    where schemaname in ('public', 'openworkflow') order by 1`)
  const found = await asOwner<{ name: string; row: string }>(
    tables
      .map(
        ({ name }) =>
          `select ${quote(name)} as name, t::text as row from ${name} t where t::text like '%${mark}%'`,
      )
      .join(" union all "),
  )
  const rows: Record<string, string[]> = {}
  for (const { name, row } of found) (rows[name] ??= []).push(row)
  for (const list of Object.values(rows)) list.sort()
  return rows
}

it("the delete of a Workspace keeps no row that names it, and no change record of its chats", async () => {
  const { orgId, mark } = await seedOrg()
  const workspaceId = `workspaces_${mark}`
  const chat = { orgId, conversationId: `conversations_${mark}` }
  // The seed cannot know this key: no column of the table names a Workspace.
  await withOrgDbContext(orgId, (db) =>
    db.insert(sandboxLocks).values({
      orgId,
      key: leaseKey(workspaceId),
      owner: "run",
      expiresAt: sql`'infinity'`,
    }),
  )
  await saveConversationSync({
    ...chat,
    sync: {
      trigger: "sync",
      branch: "chat",
      sha: "a1",
      files: 1,
      treeUrl: "https://github.com/acme/shop/tree/chat",
      turn: 1,
      syncedAt: new Date().toISOString(),
    },
  })
  await saveConversationTurnChanges({
    ...chat,
    changes: {
      runId: "run",
      turn: 1,
      startTree: "t1",
      endTree: "t2",
      finishedAt: 1,
      files: [],
    },
  })
  expect(Object.keys(await rowsOf(workspaceId))).toEqual(
    expect.arrayContaining([
      "public.sandbox_locks",
      "public.workspace_merge_waiters",
    ]),
  )
  expect(await listConversationSyncs(chat)).toHaveLength(1)
  expect(await listConversationTurnChanges(chat)).toHaveLength(1)

  await withOrgIdContext({ id: orgId, slug: mark }, () =>
    deleteWorkspace(mark, workspaceId),
  )
  expect(await rowsOf(workspaceId)).toEqual({})
  expect(await listConversationSyncs(chat)).toEqual([])
  expect(await listConversationTurnChanges(chat)).toEqual([])
})
