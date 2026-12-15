import { eq, inArray } from "drizzle-orm"
import { initLogger } from "evlog"
import pg from "pg"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { getSystemDb, initDb } from "../db/client.js"
import { ownerUrlForMigrate } from "../db/owner-migrate-url.js"
import { mcpQueryPlaces } from "../db/schema/mcp_query_places.js"
import { McpQueryCounter } from "./query-places.js"

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const failing = `mcp_query_places_fail_${suffix}`
/** The cities of this run: other tests write to the same table. */
const city = (name: string) => `${name} ${suffix}`
const cities = ["Wellington", "Suva", "Apia", "Nuku'alofa", "Old", "Kept"].map(
  city,
)

const from = (name: string, extra: Record<string, string> = {}) =>
  new Headers({
    "cf-ipcountry": "NZ",
    "cf-ipcity": city(name),
    "cf-iplatitude": "-41.28664",
    "cf-iplongitude": "174.77557",
    // What the table must never hold.
    "cf-connecting-ip": "203.0.113.7",
    authorization: "Bearer secret",
    ...extra,
  })

const rowsOf = (name: string) =>
  getSystemDb()
    .select()
    .from(mcpQueryPlaces)
    .where(eq(mcpQueryPlaces.city, city(name)))

/** Run SQL as the table owner: the app role may not make a trigger. */
async function asOwner(query: string) {
  const owner = new pg.Client({
    connectionString: ownerUrlForMigrate(process.env.DATABASE_URL ?? ""),
  })
  await owner.connect()
  try {
    return await owner.query(query)
  } finally {
    await owner.end()
  }
}

describe("MCP queries per hour and place (Postgres)", () => {
  const events: Record<string, unknown>[] = []

  beforeAll(() => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    initDb(process.env.DATABASE_URL)
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        events.push(ctx.event as Record<string, unknown>)
      },
    })
  })

  beforeEach(() => {
    events.length = 0
    // One hour for each test: a test that runs over the end of an hour
    // would else have two rows.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() })
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    return () => {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })

  afterAll(async () => {
    initLogger({ enabled: false })
    await asOwner(
      `DROP TRIGGER IF EXISTS ${failing} ON public.mcp_query_places; DROP FUNCTION IF EXISTS ${failing}()`,
    )
    await getSystemDb()
      .delete(mcpQueryPlaces)
      .where(inArray(mcpQueryPlaces.city, cities))
  })

  it("adds the calls up in memory, and writes the hour, the place and the count only", async () => {
    const task = new McpQueryCounter()
    for (let i = 0; i < 3; i++) task.count(from("Wellington"))
    expect(await rowsOf("Wellington")).toEqual([])
    await task.write()

    const hour = new Date()
    hour.setUTCMinutes(0, 0, 0)
    // `toEqual` on the full row: the table has no other column.
    expect(await rowsOf("Wellington")).toEqual([
      {
        hour,
        country: "NZ",
        city: city("Wellington"),
        latitude: -41.3,
        longitude: 174.8,
        queries: 3,
      },
    ])
    // The counts are written once.
    await task.write()
    expect((await rowsOf("Wellington"))[0]?.queries).toBe(3)
  })

  it("adds the writes of two tasks at the same time to one row for each place", async () => {
    const [one, two] = [new McpQueryCounter(), new McpQueryCounter()]
    for (let round = 0; round < 10; round++) {
      // The other order in each task: an insert in this order can deadlock.
      one.count(from("Suva"))
      one.count(from("Apia"))
      two.count(from("Apia"))
      two.count(from("Suva"))
      await Promise.all([one.write(), two.write()])
    }
    expect(await rowsOf("Suva")).toMatchObject([{ queries: 20 }])
    expect(await rowsOf("Apia")).toMatchObject([{ queries: 20 }])
    expect(events).toEqual([])
  })

  it("counts the queries with no place, and those above the limit of places, in one row of the hour", async () => {
    // An hour of its own: the row with no place has no city to name this run.
    vi.setSystemTime(new Date(Date.UTC(2090, 0, 1) + (Date.now() % 1e10)))
    const hour = new Date()
    hour.setUTCMinutes(0, 0, 0)
    const task = new McpQueryCounter()
    task.count(new Headers())
    task.count(new Headers({ "cf-ipcountry": "XX" }))
    for (let i = 0; i < 1_001; i++)
      task.count(new Headers({ "cf-ipcity": `City ${i}` }))
    try {
      await task.write()
      const rows = await getSystemDb()
        .select()
        .from(mcpQueryPlaces)
        .where(eq(mcpQueryPlaces.hour, hour))
      expect(rows).toHaveLength(1_000)
      // 2 with no place, and the 2 places above the limit.
      expect(rows.filter((row) => row.city === null)).toEqual([
        {
          hour,
          country: null,
          city: null,
          latitude: null,
          longitude: null,
          queries: 4,
        },
      ])
    } finally {
      await getSystemDb()
        .delete(mcpQueryPlaces)
        .where(eq(mcpQueryPlaces.hour, hour))
    }
  })

  it("keeps the counts of a failed write for the next one, and logs no place", async () => {
    const task = new McpQueryCounter()
    task.count(from("Nuku'alofa"))
    await asOwner(
      `CREATE FUNCTION ${failing}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = 'P0001'; END $$;
       CREATE TRIGGER ${failing} BEFORE INSERT ON public.mcp_query_places
         FOR EACH ROW WHEN (NEW.city LIKE 'Nuku%${suffix}') EXECUTE FUNCTION ${failing}()`,
    )
    try {
      await task.write()
    } finally {
      await asOwner(
        `DROP TRIGGER ${failing} ON public.mcp_query_places; DROP FUNCTION ${failing}()`,
      )
    }
    expect(await rowsOf("Nuku'alofa")).toEqual([])
    expect(events).toEqual([
      expect.objectContaining({
        level: "error",
        step: "mcp.query-places",
        sqlState: "P0001",
      }),
    ])
    expect(JSON.stringify(events)).not.toMatch(/NZ|Nuku|41\.3/)

    task.count(from("Nuku'alofa"))
    await task.write()
    expect(await rowsOf("Nuku'alofa")).toMatchObject([{ queries: 2 }])
  })

  it("deletes the rows older than 35 days at the first write of a day", async () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
    await getSystemDb()
      .insert(mcpQueryPlaces)
      .values([
        { hour: ago(36), city: city("Old"), queries: 1 },
        { hour: ago(34), city: city("Kept"), queries: 1 },
      ])
    const task = new McpQueryCounter()
    // No query, no write: not the delete either.
    await task.write()
    expect(await rowsOf("Old")).toHaveLength(1)

    task.count(from("Wellington"))
    await task.write()
    expect(await rowsOf("Old")).toEqual([])
    expect(await rowsOf("Kept")).toHaveLength(1)
  })

  it.each(["", "pr-12"])(
    "counts nothing in the deployment %j",
    async (name) => {
      vi.stubEnv("DEPLOYMENT_ENVIRONMENT", name)
      const before = await rowsOf("Wellington")
      const task = new McpQueryCounter()
      task.count(from("Wellington"))
      await task.write()
      expect(await rowsOf("Wellington")).toEqual(before)
    },
  )
})
