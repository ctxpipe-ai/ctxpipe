import { randomUUID } from "node:crypto"

import { inArray } from "drizzle-orm"
import { initLogger } from "evlog"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { organizationMcpQueries } from "../db/schema/organization-mcp-queries.js"
import { asOwner } from "../test/as-owner.js"
import { OrganizationQueryCounter } from "./organization-queries.js"

const HOUR_MS = 3_600_000
const created: string[] = []

async function addOrganization(id = `org_${randomUUID()}`): Promise<string> {
  created.push(id)
  await getSystemDb()
    .insert(organizations)
    .values({ id, name: "MCP queries", slug: id, createdAt: new Date() })
  return id
}

/** The rows that the context of the organization shows, in hour order. */
const rowsOf = (orgId: string) =>
  withOrgDbContext(orgId, (db) =>
    db
      .select()
      .from(organizationMcpQueries)
      .orderBy(organizationMcpQueries.hour),
  )

/** Runs `work` with a trigger on each new row of the organization. */
async function withInsertTrigger(
  orgId: string,
  body: string,
  work: () => Promise<unknown>,
): Promise<void> {
  const name = `mcp_queries_${randomUUID().replaceAll("-", "")}`
  await asOwner(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$;
     CREATE TRIGGER ${name} BEFORE INSERT ON public.organization_mcp_queries
       FOR EACH ROW WHEN (NEW.org_id = '${orgId}') EXECUTE FUNCTION ${name}()`,
  )
  try {
    await work()
  } finally {
    await asOwner(
      `DROP TRIGGER ${name} ON public.organization_mcp_queries; DROP FUNCTION ${name}()`,
    )
  }
}

describe("MCP queries per organization and hour (Postgres)", () => {
  const events: Record<string, unknown>[] = []
  /** The start of the hour of the test. */
  let hour: Date

  beforeAll(() => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    initDb(process.env.DATABASE_URL)
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        // `withOrgDbContext` logs each rollback too.
        if (ctx.event.step === "mcp.organization-queries")
          events.push(ctx.event as Record<string, unknown>)
      },
    })
  })

  beforeEach(() => {
    events.length = 0
    // One hour for each test: a test that runs over the end of an hour
    // would else have two rows.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() })
    hour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS)
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    return () => {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })

  afterAll(async () => {
    initLogger({ enabled: false })
    await getSystemDb()
      .delete(organizations)
      .where(inArray(organizations.id, created))
    await closeDb()
  })

  it("adds the queries up in memory, and writes the organization, the hour and the count only", async () => {
    const [a, b] = [await addOrganization(), await addOrganization()]
    const task = new OrganizationQueryCounter()
    for (let i = 0; i < 3; i++) task.count(a)
    task.count(b)
    expect(await rowsOf(a)).toEqual([])
    await task.write()
    // `toEqual` on the full row: the table has no other column. The context
    // of an organization shows no row of the other one.
    expect(await rowsOf(a)).toEqual([{ orgId: a, hour, queries: 3 }])
    expect(await rowsOf(b)).toEqual([{ orgId: b, hour, queries: 1 }])
    expect(await getSystemDb().select().from(organizationMcpQueries)).toEqual(
      [],
    )

    // The counts are written once, and a later count is added.
    await task.write()
    expect(await rowsOf(a)).toEqual([{ orgId: a, hour, queries: 3 }])
    task.count(a)
    const next = new Date(hour.getTime() + HOUR_MS)
    vi.setSystemTime(next)
    task.count(a)
    await task.write()
    expect(await rowsOf(a)).toEqual([
      { orgId: a, hour, queries: 4 },
      { orgId: a, hour: next, queries: 1 },
    ])
  })

  it("refuses a row of another organization", async () => {
    const [a, b] = [await addOrganization(), await addOrganization()]
    await expect(
      withOrgDbContext(a, (db) =>
        db
          .insert(organizationMcpQueries)
          .values({ orgId: b, hour, queries: 1 }),
      ),
    ).rejects.toMatchObject({ cause: { code: "42501" } })
  })

  it("adds the writes of two tasks at the same time", async () => {
    const orgId = await addOrganization()
    const next = new Date(hour.getTime() + HOUR_MS)
    const [one, two] = [
      new OrganizationQueryCounter(),
      new OrganizationQueryCounter(),
    ]
    // The other order of the hours in each task, as after a failed write.
    for (const [task, at] of [
      [one, hour],
      [two, next],
      [one, next],
      [two, hour],
    ] as const) {
      vi.setSystemTime(at)
      task.count(orgId)
    }
    // The wait before each row makes the two inserts run at the same time: in
    // the order of the counts, they deadlock.
    await withInsertTrigger(orgId, "PERFORM pg_sleep(0.1); RETURN NEW;", () =>
      Promise.all([one.write(), two.write()]),
    )
    expect(events).toEqual([])
    expect(await rowsOf(orgId)).toEqual([
      { orgId, hour, queries: 2 },
      { orgId, hour: next, queries: 2 },
    ])
  })

  it("keeps the counts of a failed write for the next one, and writes the other organizations", async () => {
    const [refused, other] = [await addOrganization(), await addOrganization()]
    const task = new OrganizationQueryCounter()
    task.count(refused)
    task.count(other)
    await withInsertTrigger(
      refused,
      "RAISE EXCEPTION 'refused' USING ERRCODE = 'P0001';",
      () => task.write(),
    )
    expect(await rowsOf(refused)).toEqual([])
    expect(await rowsOf(other)).toEqual([{ orgId: other, hour, queries: 1 }])
    expect(events).toEqual([
      expect.objectContaining({
        level: "error",
        sqlState: "P0001",
      }),
    ])

    task.count(refused)
    await task.write()
    expect(await rowsOf(refused)).toEqual([
      { orgId: refused, hour, queries: 2 },
    ])
  })

  it("drops the counts of a deleted organization, with no error", async () => {
    const gone = `org_${randomUUID()}`
    const kept = await addOrganization()
    const task = new OrganizationQueryCounter()
    task.count(gone)
    task.count(kept)
    await task.write()
    expect(await rowsOf(kept)).toEqual([{ orgId: kept, hour, queries: 1 }])
    expect(events).toEqual([])
    // Its count is gone: the organization now exists, and no row comes.
    await addOrganization(gone)
    task.count(kept)
    await task.write()
    expect(await rowsOf(gone)).toEqual([])
  })

  it("deletes the rows of each organization older than 35 days on each day, and no write waits for it", async () => {
    const [asks, quiet] = [await addOrganization(), await addOrganization()]
    const ago = (days: number) => new Date(Date.now() - days * 24 * HOUR_MS)
    const old = { orgId: quiet, hour: ago(36), queries: 1 }
    const kept = { orgId: quiet, hour: ago(34), queries: 1 }
    await withOrgDbContext(quiet, (db) =>
      db.insert(organizationMcpQueries).values([old, kept]),
    )
    const task = new OrganizationQueryCounter()
    // No query, no SQL: not the delete either.
    await task.write()
    expect(await rowsOf(quiet)).toEqual([old, kept])

    // A lock holds the delete back. The writes go on.
    const [locked, unlock] = [
      Promise.withResolvers<null>(),
      Promise.withResolvers<null>(),
    ]
    const lock = withOrgDbContext(quiet, async (db) => {
      await db.select().from(organizationMcpQueries).for("update")
      locked.resolve(null)
      await unlock.promise
    })
    await locked.promise
    for (let i = 0; i < 2; i++) {
      task.count(asks)
      await task.write()
    }
    expect(await rowsOf(asks)).toEqual([{ orgId: asks, hour, queries: 2 }])
    expect(await rowsOf(quiet)).toEqual([old, kept])
    unlock.resolve(null)
    await lock
    await vi.waitFor(async () => expect(await rowsOf(quiet)).toEqual([kept]))

    // The next day deletes again.
    vi.setSystemTime(Date.now() + 2 * 24 * HOUR_MS)
    task.count(asks)
    await task.write()
    await vi.waitFor(async () => expect(await rowsOf(quiet)).toEqual([]))
  })

  it.each(["", "pr-12"])(
    "counts nothing in the deployment %j",
    async (name) => {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", name)
      const orgId = await addOrganization()
      const task = new OrganizationQueryCounter()
      task.count(orgId)
      await task.write()
      expect(await rowsOf(orgId)).toEqual([])
    },
  )
})
