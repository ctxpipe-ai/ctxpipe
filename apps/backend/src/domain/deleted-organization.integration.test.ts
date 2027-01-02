import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"
import { eq, getTableName, inArray, sql } from "drizzle-orm"
import { http, HttpResponse, passthrough } from "msw"
import { setupServer } from "msw/node"
import { OpenWorkflow } from "openworkflow"
import type { BackendPostgres } from "openworkflow/postgres"
import pg from "pg"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { withOrgIdContext } from "../auth/withAuth.js"
import { parseEnv } from "../config/env.js"
import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { ownerUrlForMigrate } from "../db/owner-migrate-url.js"
import {
  apikeys,
  oauthClients,
  oauthConsents,
  oauthResources,
  organizations,
  sessions,
  users,
} from "../db/schema/auth.js"
import { confluenceSyncTargets } from "../db/schema/confluenceSyncTargets.js"
import { oauthGrantOrganizations } from "../db/schema/oauth_grant_organizations.js"
import { workspaceMergeWaiters } from "../db/schema/sandbox-locks.js"
import {
  orgFirstWorkspaces,
  workspaceSandboxInstances,
} from "../db/schema/workspaces.js"
import {
  listConversationSyncs,
  listConversationTurnChanges,
  saveConversationSync,
  saveConversationTurnChanges,
} from "../models/conversation-turn-changes.js"
import { sandboxGitTokenStore } from "../models/sandbox-git-tokens.js"
import { deleteWorkspace } from "../models/workspaces.js"
import {
  enqueueKnowledgePurge,
  queueDeletedOrgPurges,
} from "../openworkflow/enqueue-knowledge-purge.js"
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { connectOpenWorkflowBackend } from "../openworkflow/storable-backend.js"
import { knowledgePurge } from "../openworkflow/workflows/knowledge-purge.js"
import { asOwner } from "../test/as-owner.js"
import { passHourAfterCancel, skipPurgeSleeps } from "../test/purge-sleeps.js"
import {
  deletedOrgsWithRows,
  deleteRowsOfDeletedOrg,
  REFERENCE_TABLES,
  SEARCHED_TABLES,
} from "./deleted-organization.js"
import { deleteOrganization } from "./organization-admin.js"
import { deleteRepositoryWithCodesearchData } from "./repositoryDeletion.js"
import { sweepConversationSandboxes } from "./workspaces/conversation-sandbox-lifecycle.js"
import { takeWorkspaceMergeLease } from "./workspaces/merge-lease.js"

const here = fileURLToPath(new URL(".", import.meta.url))
config({ path: resolve(here, "../../.env.local"), quiet: true })

/*
 * The delete of an organization keeps no row of it. The test reads the tables
 * from the database: a new table that names an organization or a Workspace,
 * or that hangs on such a table, gets a row here with no change of the test.
 * The test then fails until the delete covers the table.
 */

/** The tables that keep a row on purpose. */
const KEPT = new Set([
  // Ids and fixed values, for the retention period (ADR-084).
  "audit_events",
  // The row of a user. The delete clears only its organization.
  "sessions",
])

type Column = {
  table: string
  name: string
  type: string
  required: boolean
  /** The table of its foreign key. */
  parent: string | null
  /** The key is required, and the delete of the parent deletes the row. */
  cascade: boolean
}

let columns: Column[]
let backend: BackendPostgres
let worker: ReturnType<OpenWorkflow["newWorker"]>
const userId = `user_${randomUUID()}`
/** An OAuth resource belongs to no organization. */
const resourceId = `resource_${randomUUID()}`
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`

/** The answer of GitHub to the revoke of a token. */
let revokeStatus = 204
// Codesearch purges each repository. Its own tests prove what it deletes.
const server = setupServer(
  http.delete(
    "https://api.github.com/installation/token",
    () => new HttpResponse(null, { status: revokeStatus }),
  ),
  http.post("*/purge", () => HttpResponse.json({})),
  http.all("*", () => passthrough()),
)

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required")
  // No ClickHouse: `knowledge-purge.contract.test.ts` has its rows.
  vi.stubEnv("CLICKHOUSE_URL", "")
  server.listen()
  initDb(url)
  columns = await asOwner<Column>(`
    select c.relname as "table", a.attname as name,
      format_type(a.atttypid, a.atttypmod) as type,
      a.attnotnull and not a.atthasdef and a.attidentity = '' as required,
      p.relname as parent,
      a.attnotnull and coalesce(f.confdeltype = 'c', false) as cascade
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
  backend = await connectOpenWorkflowBackend(url, openWorkflowNamespaceId())
  const runner = new OpenWorkflow({ backend })
  runner.implementWorkflow(knowledgePurge.spec, knowledgePurge.fn)
  worker = runner.newWorker({ concurrency: 4 })
  await worker.start()
})

afterAll(async () => {
  await worker?.stop()
  await backend?.stop()
  await getSystemDb().delete(users).where(eq(users.id, userId))
  await getSystemDb()
    .delete(oauthResources)
    .where(eq(oauthResources.id, resourceId))
  await closeDb()
  server.close()
  vi.unstubAllEnvs()
})

const sync = {
  trigger: "sync" as const,
  branch: "chat",
  sha: "a1",
  files: 1,
  treeUrl: "https://github.com/acme/shop/tree/chat",
  turn: 1,
  syncedAt: "2026-01-01T00:00:00.000Z",
}

/** `reference_id` is an organization or a user in the tables of Better Auth. */
const namesOrg = (name: string) =>
  /(^|_)(org|organization|reference)_id$/.test(name)
/** Not the id of a workspace at Linear or Notion. */
const namesWorkspace = (name: string) =>
  /(^|_)workspace_id$/.test(name) && !/^(linear|notion)_/.test(name)

/** The tables that hold rows of an organization, found from the schema. */
function orgTables(kept = KEPT): string[] {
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
  return [...owned].filter((table) => !kept.has(table))
}

/** Whether the purge of the organization sleeps now, between two passes. */
const purgeSleeps = async (orgId: string) =>
  (
    await getSystemDb().execute(sql`
      select 1 from openworkflow.step_attempts s
      join openworkflow.workflow_runs r
        on r.namespace_id = s.namespace_id and r.id = s.workflow_run_id
      where r.workflow_name = 'knowledge-purge'
        and r.input->>'orgId' = ${orgId}
        and s.kind = 'sleep' and s.status = 'running'`)
  ).rows.length > 0

/** A workflow run of the organization that does not start before tomorrow. */
const addRun = (
  orgId: string,
  run: string,
  {
    namespace = openWorkflowNamespaceId(),
    workflow = "repository-index",
    status = "pending",
  } = {},
) =>
  getSystemDb().execute(sql`
    insert into openworkflow.workflow_runs
      (namespace_id, id, workflow_name, status, config, input, attempts, available_at, created_at, updated_at)
    values (${namespace}, ${run}, ${workflow}, ${status}, '{}',
      ${JSON.stringify({ orgId })}::jsonb, 0, now() + interval '1 day', now(), now())`)

/** An organization with a row in each table, and with workflow runs. */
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
    "workspace_sandbox_instances.kind": "'chat'",
    "workspace_sandbox_instances.state": "'live'",
    // Not a start that is in flight.
    "workspace_sandbox_instances.last_heartbeat_at": "'2026-01-01'",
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
  await getSystemDb()
    .insert(sessions)
    .values({
      id: `session_${randomUUID()}`,
      token: randomUUID(),
      userId,
      activeOrganizationId: orgId,
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  // An ended run with a step output, and a run that did not start yet.
  // The run of an operator job is an audit record: it stays (ADR-074).
  for (const [status, workflow] of [
    ["completed", "repository-index"],
    ["pending", "repository-index"],
    ["completed", "admin.delete-organization"],
  ]) {
    const run = `${workflow}_${status}_${mark}`
    await addRun(orgId, run, { workflow, status })
    if (workflow === "repository-index")
      await getSystemDb().execute(sql`
      insert into openworkflow.step_attempts
        (namespace_id, id, workflow_run_id, step_name, kind, status, config, output, created_at, updated_at)
      values (${openWorkflowNamespaceId()}, ${`step_${run}`}, ${run}, 'index', 'function', 'completed', '{}',
        ${JSON.stringify({ text: mark })}::jsonb, now(), now())`)
  }
  return { orgId, mark, tables }
}

function sample(table: string, type: string, mark: string): string {
  if (type === "text") return quote(`${table}_${mark}`)
  if (type === "jsonb") return `'{}'`
  if (type === "boolean") return "false"
  if (type.startsWith("timestamp") || type === "date") return "now()"
  if (type.endsWith("[]")) return `'{}'`
  return "1"
}

/** Each row whose text has the value, by table. `public` has the tables of ctxpipe. */
async function rowsOf(
  value: string,
  schemas = ["public", "openworkflow"],
): Promise<Record<string, string[]>> {
  const tables = await asOwner<{ name: string }>(`
    select format('%I.%I', schemaname, tablename) as name from pg_tables
    where schemaname in (${schemas.map(quote).join(", ")}) order by 1`)
  const found = await asOwner<{ name: string; row: string }>(
    tables
      .map(
        ({ name }) =>
          `select ${quote(name)} as name, t::text as row from ${name} t where t::text like '%${value}%'`,
      )
      .join(" union all "),
  )
  const rows: Record<string, string[]> = {}
  for (const { name, row } of found) (rows[name] ??= []).push(row)
  for (const list of Object.values(rows)) list.sort()
  return rows
}

const operatorRun = (row: string) => row.includes("admin.delete-organization")

/** The rows that the delete missed. The audit log and the purge stay. */
async function leftOf(mark: string) {
  const rows = await rowsOf(mark)
  delete rows["public.audit_events"]
  const purge = (row: string) => row.includes("knowledge-purge")
  const runs = rows["openworkflow.workflow_runs"]?.filter(
    (row) => !purge(row) && !operatorRun(row),
  )
  delete rows["openworkflow.workflow_runs"]
  return runs?.length ? { ...rows, runs } : rows
}

const purgesOf = async (orgId: string) =>
  (
    await getSystemDb().execute<{ status: string }>(sql`
      select status from openworkflow.workflow_runs
      where namespace_id = ${openWorkflowNamespaceId()}
        and workflow_name = 'knowledge-purge' and input->>'orgId' = ${orgId}`)
  ).rows.map((row) => row.status)

const purged = (orgId: string) =>
  vi.waitFor(
    async () => {
      await skipPurgeSleeps(orgId)
      expect(await purgesOf(orgId)).toEqual(["completed"])
    },
    { timeout: 60_000, interval: 200 },
  )

/** The deploy uses the owner URL: row-level security hides the rows from the app role. */
async function asDeploy<T>(run: () => Promise<T>): Promise<T> {
  const appUrl = process.env.DATABASE_URL ?? ""
  await closeDb()
  initDb(ownerUrlForMigrate(appUrl))
  try {
    return await run()
  } finally {
    await closeDb()
    initDb(appUrl)
  }
}

it("the delete of an organization keeps no row of it in any table, and changes no row of another organization", async () => {
  const deleted = await seedOrg()
  const other = await seedOrg()
  // The seed reached each table that it found.
  expect(Object.keys(await rowsOf(deleted.mark))).toEqual(
    expect.arrayContaining(deleted.tables.map((table) => `public.${table}`)),
  )
  // A grant for both organizations stays, and allows only the other one.
  const grantId = `ogr_${randomUUID()}`
  await getSystemDb()
    .insert(oauthConsents)
    .values({
      id: grantId,
      clientId: `oauth_clients_${other.mark}`,
      userId,
      referenceId: grantId,
      scopes: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  await getSystemDb()
    .insert(oauthGrantOrganizations)
    .values(
      [deleted, other].map(({ orgId }) => ({ grantId, organizationId: orgId })),
    )
  const before = await rowsOf(other.mark)

  await deleteOrganization(deleted.orgId)
  await vi.waitFor(
    async () => {
      await skipPurgeSleeps(deleted.orgId)
      expect(await leftOf(deleted.mark)).toEqual({})
    },
    { timeout: 60_000, interval: 200 },
  )
  // A late step writes a row, and a late turn queues a run.
  await saveConversationSync({
    orgId: deleted.orgId,
    conversationId: `conversations_${deleted.mark}`,
    sync,
  })
  await addRun(deleted.orgId, `late_${deleted.mark}`)
  await purged(deleted.orgId)

  expect(await leftOf(deleted.mark)).toEqual({})
  expect(
    (await rowsOf(deleted.mark))["openworkflow.workflow_runs"]?.filter(
      operatorRun,
    ),
  ).toHaveLength(1)
  expect(await rowsOf(other.mark)).toEqual(before)
  expect(Object.keys(await rowsOf(grantId))).toEqual([
    "public.oauth_consents",
    "public.oauth_grant_organizations",
  ])
})

it("the purge waits one hour for a run that was active, in each namespace, before it deletes a row", async () => {
  const { orgId, mark } = await seedOrg()
  const run = `other_${mark}`
  await addRun(orgId, run, { namespace: "other", status: "running" })
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))

  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(true)
  const left = await rowsOf(mark)
  // The access is cut at once.
  expect(left["public.workspace_sandbox_git_tokens"]).toBeUndefined()
  expect(left["public.workspace_sandbox_instances"]).toBeUndefined()
  expect(left["public.workspaces"]).toHaveLength(1)
  expect(
    left["openworkflow.workflow_runs"]?.find((row) => row.includes(run)),
  ).toContain("canceled")

  // The step of the run that was in progress still writes a row.
  await saveConversationSync({
    orgId,
    conversationId: `conversations_${mark}`,
    sync,
  })
  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(true)
  expect((await rowsOf(mark))["public.workspaces"]).toHaveLength(1)

  await passHourAfterCancel(orgId)
  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(true)
  expect(await leftOf(mark)).toEqual({})
  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(false)
})

it("the purge cuts the access while ClickHouse is down, and the sandbox sweep tries a failed revoke again", async () => {
  const { orgId, mark } = await seedOrg()
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  const tokens = sandboxGitTokenStore(orgId, parseEnv(process.env))
  await tokens.add(`run:${mark}`, "token")
  const sweeps = async () =>
    (await rowsOf(mark))["openworkflow.workflow_runs"]?.filter((row) =>
      row.includes("conversation-sandbox-sweep"),
    ) ?? []
  // The sweep that waits already stays too.
  await addRun(orgId, `sweep_${mark}`, {
    workflow: "conversation-sandbox-sweep",
  })
  revokeStatus = 500
  vi.stubEnv("CLICKHOUSE_URL", "http://default:x@127.0.0.1:1/ctxpipe")
  try {
    await enqueueKnowledgePurge({ orgId, workspaceId: null })
    await vi.waitFor(
      async () => {
        const failed = await getSystemDb().execute(sql`
          select 1 from openworkflow.step_attempts s
          join openworkflow.workflow_runs r
            on r.namespace_id = s.namespace_id and r.id = s.workflow_run_id
          where r.input->>'orgId' = ${orgId}
            and s.step_name = 'purge-knowledge-plane' and s.status = 'failed'`)
        expect(failed.rows.length).toBeGreaterThan(0)
      },
      { timeout: 30_000, interval: 100 },
    )
    const left = await rowsOf(mark)
    // Only the token whose revoke failed is left.
    expect(left["public.workspace_sandbox_git_tokens"]).toHaveLength(1)
    expect(left["public.workspace_sandbox_instances"]).toBeUndefined()
    expect(left["public.workspaces"]).toHaveLength(1)
    const pending = left["openworkflow.workflow_runs"]?.filter(
      (row) => !row.includes("knowledge-purge") && row.includes(",pending,"),
    )
    expect(pending).toHaveLength(2)
    expect(await sweeps()).toEqual(expect.arrayContaining(pending ?? []))

    // What the next sweep does. It ends its chain when nothing is left.
    revokeStatus = 204
    expect(await sweepConversationSandboxes(orgId)).toMatchObject({
      nextSweepAt: null,
    })
    expect(await tokens.list("")).toEqual([])

    // The runs of the sweep go with the other rows, and no new one comes.
    await passHourAfterCancel(orgId)
    expect(await deleteRowsOfDeletedOrg(orgId)).toBe(true)
    expect(await sweeps()).toEqual([])
    expect(await deleteRowsOfDeletedOrg(orgId)).toBe(false)
    expect(await sweeps()).toEqual([])
  } finally {
    revokeStatus = 204
    vi.stubEnv("CLICKHOUSE_URL", "")
    // The run and its run of the next day.
    await getSystemDb().execute(sql`
      delete from openworkflow.workflow_runs
      where workflow_name = 'knowledge-purge' and input->>'orgId' = ${orgId}`)
  }
})

it("the purge keeps the row of a sandbox that starts at the delete, until it can destroy the sandbox", async () => {
  const { orgId, mark } = await seedOrg()
  const id = `workspace_sandbox_instances_${mark}`
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  const setHeartbeat = (lastHeartbeatAt: Date) =>
    withOrgDbContext(orgId, (db) =>
      db
        .update(workspaceSandboxInstances)
        .set({ lastHeartbeatAt })
        .where(eq(workspaceSandboxInstances.id, id)),
    )
  const sandboxes = async () =>
    (await rowsOf(mark))["public.workspace_sandbox_instances"] ?? []

  // The start reserved its row, and it did not record its sandbox yet.
  await setHeartbeat(new Date())
  await expect(deleteRowsOfDeletedOrg(orgId)).rejects.toThrow("is left")
  expect(await sandboxes()).toHaveLength(1)

  await passHourAfterCancel(orgId)
  // The reservation is old. Another start records its row after the sweep:
  // the sweep does not see it, because its transaction is still open.
  await setHeartbeat(new Date(0))
  const start = new pg.Client({
    connectionString: ownerUrlForMigrate(process.env.DATABASE_URL ?? ""),
  })
  await start.connect()
  try {
    await start.query("begin")
    await start.query(
      `insert into workspace_sandbox_instances
         (id, kind, org_id, workspace_id, state, last_heartbeat_at)
       values ($1, 'chat', $2, $3, 'live', '2026-01-01')`,
      [`late_${mark}`, orgId, `workspaces_${mark}`],
    )
    const purge = expect(deleteRowsOfDeletedOrg(orgId)).rejects.toThrow(
      "A sandbox of the organization is left",
    )
    await vi.waitFor(
      async () =>
        expect(
          await asOwner(
            `select 1 from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'
               and query like '%"workspaces"%for update%'`,
          ),
        ).toHaveLength(1),
      { timeout: 10_000, interval: 50 },
    )
    await start.query("commit")
    await purge
  } finally {
    await start.end()
  }
  expect(await sandboxes()).toHaveLength(1)

  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(true)
  expect(await leftOf(mark)).toEqual({})
  expect(await deleteRowsOfDeletedOrg(orgId)).toBe(false)
})

it("a purge whose first pass crashed after its deletes still deletes a row that comes later", async () => {
  const { orgId, mark } = await seedOrg()
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  // The attempt that crashed: its deletes are done, its result is not stored.
  await deleteRowsOfDeletedOrg(orgId)
  await passHourAfterCancel(orgId)
  await deleteRowsOfDeletedOrg(orgId)
  expect(await leftOf(mark)).toEqual({})
  await enqueueKnowledgePurge({ orgId, workspaceId: null })
  await vi.waitFor(async () => expect(await purgeSleeps(orgId)).toBe(true), {
    timeout: 20_000,
    interval: 50,
  })
  await addRun(orgId, `late_${mark}`)
  await purged(orgId)
  expect(await leftOf(mark)).toEqual({})
})

it("a purge fails when the organization still gets new rows after the last pass", async () => {
  const orgId = `org_${randomUUID()}`
  await addRun(orgId, randomUUID())
  await enqueueKnowledgePurge({ orgId, workspaceId: null })
  await vi.waitFor(
    async () => {
      // A new row after each pass, while the purge sleeps.
      if (await purgeSleeps(orgId)) {
        await addRun(orgId, randomUUID())
        await skipPurgeSleeps(orgId)
      }
      expect(await purgesOf(orgId)).toEqual(["failed"])
    },
    { timeout: 60_000, interval: 50 },
  )
})

it("a deploy purges the rows of an organization that no longer exists, and a second deploy finds nothing to purge", async () => {
  const gone = await seedOrg()
  const live = await seedOrg()
  await getSystemDb()
    .delete(organizations)
    .where(eq(organizations.id, gone.orgId))
  expect(await leftOf(gone.mark)).not.toEqual({})
  const before = await rowsOf(live.mark)

  // Only these two: other test files can have rows of an organization that
  // has no row.
  const deploy = () =>
    asDeploy(() =>
      queueDeletedOrgPurges(async () =>
        (await deletedOrgsWithRows()).filter((id) =>
          [gone.orgId, live.orgId].includes(id),
        ),
      ),
    )
  await deploy()
  expect(await purgesOf(gone.orgId)).toHaveLength(1)
  await purged(gone.orgId)
  expect(await leftOf(gone.mark)).toEqual({})

  await deploy()
  expect(await purgesOf(gone.orgId)).toEqual(["completed"])
  expect(await purgesOf(live.orgId)).toEqual([])
  expect(await rowsOf(live.mark)).toEqual(before)
})

it("the delete of a Workspace keeps no row of the tables of ctxpipe that names it, and no change record of its chats", async () => {
  const { orgId, mark } = await seedOrg()
  const workspaceId = `workspaces_${mark}`
  const chat = { orgId, conversationId: `conversations_${mark}` }
  const lease = { orgId, workspaceId, runId: "run" }
  expect(await takeWorkspaceMergeLease(lease)).toEqual({ taken: true })
  // The take deleted the waiter of the seed, because its run does not exist.
  await withOrgDbContext(orgId, (db) =>
    db
      .insert(workspaceMergeWaiters)
      .values({ orgId, workspaceId, runId: "waiter" }),
  )
  await saveConversationSync({
    ...chat,
    sync,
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
  // The merge that waited wakes, and leaves no lease.
  await expect(
    takeWorkspaceMergeLease({ ...lease, runId: "waiter" }),
  ).rejects.toThrow("The Workspace of the merge is deleted")
  expect(await rowsOf(workspaceId, ["public"])).toEqual({})
  expect(await listConversationSyncs(chat)).toEqual([])
  expect(await listConversationTurnChanges(chat)).toEqual([])
})

it("the delete of a repository keeps no row of the tables of ctxpipe that names it", async () => {
  const { orgId, mark } = await seedOrg()
  const repositoryId = `repositories_${mark}`
  await withOrgDbContext(orgId, async (db) => {
    await db
      .update(orgFirstWorkspaces)
      .set({ sourceRepositoryId: repositoryId })
      .where(eq(orgFirstWorkspaces.orgId, orgId))
    // An admin removes the sync target first: its foreign key refuses the
    // delete of the repository.
    await db
      .delete(confluenceSyncTargets)
      .where(eq(confluenceSyncTargets.orgId, orgId))
  })

  await deleteRepositoryWithCodesearchData({ orgId, repositoryId })
  expect(await rowsOf(repositoryId, ["public"])).toEqual({})
})

it("each table with rows of an organization is read by the deploy, or its rows go with a row that the deploy reads", () => {
  const covered = new Set([
    "organizations",
    ...[...SEARCHED_TABLES, ...REFERENCE_TABLES, sessions].map((table) =>
      getTableName(table),
    ),
  ])
  for (let size = -1; size !== covered.size;) {
    size = covered.size
    for (const { table, parent, cascade } of columns)
      if (cascade && parent && covered.has(parent)) covered.add(table)
  }
  expect(orgTables(new Set()).filter((table) => !covered.has(table))).toEqual([
    // It stays on purpose for the retention period (ADR-084).
    "audit_events",
  ])
})

it("a deploy finds a deleted organization of which only an API key, a session or an old OAuth grant is left", async () => {
  const [ofKey, ofSession, ofGrant] = Array.from(
    { length: 3 },
    () => `org_${randomUUID()}`,
  ) as [string, string, string]
  const db = getSystemDb()
  const at = { createdAt: new Date(), updatedAt: new Date() }
  await db.insert(apikeys).values({
    id: ofKey,
    configId: "organization",
    referenceId: ofKey,
    key: ofKey,
    ...at,
  })
  await db.insert(sessions).values({
    id: ofSession,
    token: ofSession,
    userId,
    activeOrganizationId: ofSession,
    expiresAt: new Date(),
    ...at,
  })
  await db.insert(oauthClients).values({
    id: ofGrant,
    clientId: ofGrant,
    referenceId: ofGrant,
    redirectUris: [],
    ...at,
  })

  // The reference of this client is a user, who exists.
  const ofUser = `client_${randomUUID()}`
  await db.insert(oauthClients).values({
    id: ofUser,
    clientId: ofUser,
    referenceId: userId,
    redirectUris: [],
    ...at,
  })

  // A newer grant, a personal key of a user who is deleted, and no value.
  const ofNewGrant = `ogr_${randomUUID()}`
  const ofPersonalKey = `user_${randomUUID()}`
  const ofNothing = `client_${randomUUID()}`
  for (const [id, referenceId] of [
    [ofNewGrant, ofNewGrant],
    [ofNothing, ""],
  ] as const)
    await db
      .insert(oauthClients)
      .values({ id, clientId: id, referenceId, redirectUris: [], ...at })
  await db.insert(apikeys).values({
    id: ofPersonalKey,
    configId: "default",
    referenceId: ofPersonalKey,
    key: ofPersonalKey,
    ...at,
  })

  const found = await asDeploy(deletedOrgsWithRows)
  expect(found).toEqual(expect.arrayContaining([ofKey, ofSession, ofGrant]))
  for (const id of [userId, ofNewGrant, ofPersonalKey, ""])
    expect(found).not.toContain(id)

  await getSystemDb()
    .delete(apikeys)
    .where(inArray(apikeys.id, [ofKey, ofPersonalKey]))
  await getSystemDb()
    .delete(oauthClients)
    .where(inArray(oauthClients.id, [ofGrant, ofUser, ofNewGrant, ofNothing]))
})
