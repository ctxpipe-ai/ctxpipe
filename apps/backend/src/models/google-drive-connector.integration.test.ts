import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { parseEnv } from "../config/env.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import { connections } from "../db/schema/connections.js"
import { seedSourcesOrg } from "../test/workspace-sources-fixture.js"
import {
  addGoogleDrivePickedFiles,
  getGoogleDriveConnection,
  markGoogleDriveConnectionRevoked,
  refreshGoogleDriveConnectionTokens,
  saveGoogleDriveConnection,
} from "./google-drive-connector.js"

const plan = { id: "1PlanDoc000001", name: "Launch plan" }

describe("Google Drive connection (Postgres)", () => {
  let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
  let env: ReturnType<typeof parseEnv>

  const save = (accountId: string, refreshToken = "refresh-1") =>
    saveGoogleDriveConnection({
      orgId: seed.orgId,
      env,
      ownerUserId: "user_fixture",
      account: { id: accountId, name: "Robin Lee" },
      tokens: {
        accessToken: "access-1",
        refreshToken,
        accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    })

  async function connect(accountId: string) {
    const saved = await save(accountId)
    if (!saved.ok) throw new Error(saved.reason)
    const read = async () => {
      const connection = await getGoogleDriveConnection(
        seed.orgId,
        saved.connectionId,
        env,
      )
      if (!connection) throw new Error("no connection")
      return connection
    }
    return { connection: await read(), read }
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this integration test")
    seed = await seedSourcesOrg("gdrive_model")
    env = parseEnv(process.env)
  })
  afterAll(() => seed.cleanup())

  it("makes one row when two callbacks of one account end at the same time", async () => {
    const [first, second] = await Promise.all([save("twice"), save("twice")])
    expect(first.ok && second.ok && first.connectionId).toBe(
      second.ok && second.connectionId,
    )
  })

  it("keeps the files that a person picks while the tokens refresh", async () => {
    const { connection, read } = await connect("pick-in-refresh")
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const refreshing = refreshGoogleDriveConnectionTokens({
      connection,
      env,
      refresh: async () => {
        await answered
        return {
          accessToken: "access-2",
          refreshToken: null,
          accessTokenExpiresAt: null,
        }
      },
    })
    // The pick holds the row while the refresh saves its tokens.
    await withOrgDbContext(seed.orgId, async (db) => {
      await db
        .update(connections)
        .set({ updatedAt: new Date() })
        .where(eq(connections.id, connection.id))
      const { rows } = await db.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid`,
      )
      answer()
      await vi.waitFor(
        async () => {
          const waiting = await getSystemDb().execute(
            sql`select pid from pg_stat_activity where ${rows[0]?.pid} = any(pg_blocking_pids(pid))`,
          )
          expect(waiting.rows).not.toEqual([])
        },
        { timeout: 10_000 },
      )
      const [row] = await db
        .select({ config: connections.config })
        .from(connections)
        .where(eq(connections.id, connection.id))
      await db
        .update(connections)
        .set({ config: { ...row?.config, pickedFiles: [plan] } })
        .where(eq(connections.id, connection.id))
    })
    await refreshing

    expect(await read()).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-1",
      pickedFiles: [plan],
    })
  })

  it("does not mark a connection revoked that has a reconnect in between", async () => {
    const { connection, read } = await connect("reconnected")
    await save("reconnected", "refresh-2")

    await markGoogleDriveConnectionRevoked(connection, env)
    expect((await read()).status).toBe("installed")

    await markGoogleDriveConnectionRevoked(await read(), env)
    expect((await read()).status).toBe("revoked")
  })

  it("adds each picked file one time, with its new name, up to the limit", async () => {
    const { connection, read } = await connect("picked")
    const add = (files: Array<typeof plan>) =>
      addGoogleDrivePickedFiles({
        orgId: seed.orgId,
        connectionId: connection.id,
        files,
      })
    await add([plan])
    expect(await add([{ ...plan, name: "Plan 2027" }])).toEqual([
      { ...plan, name: "Plan 2027" },
    ])
    const many = Array.from({ length: 1000 }, (_, i) => ({
      ...plan,
      id: `1ManyDocs${i}`,
    }))
    expect(await add(many)).toBeNull()
    expect((await read()).pickedFiles).toHaveLength(1)
  })
})
