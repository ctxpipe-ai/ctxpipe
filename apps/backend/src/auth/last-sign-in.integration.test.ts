import { desc, eq } from "drizzle-orm"
import { initLogger } from "evlog"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import { createApp } from "../app/app.js"
import { getSystemDb } from "../db/client.js"
import { sessions } from "../db/schema/auth.js"
import { userLastSignIn } from "../db/schema/user_last_sign_in.js"
import { asOwner } from "../test/as-owner.js"
import { getAuth } from "./config.js"
import { recordLastSignIn } from "./last-sign-in.js"

// The app loads the conversation graph, which builds its model at import time.
vi.hoisted(() => vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key"))

const PASSWORD = "integration-seed-password"
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const failing = `last_sign_in_fails_${suffix}`

describe("the last sign-in place (Postgres)", () => {
  let seed: SeededOrg
  const events: Record<string, unknown>[] = []
  const base = process.env.AUTH_BASE_URL ?? "http://localhost:3000"

  /** A sign-in through Better Auth's handler, as Cloudflare forwards it. */
  async function signIn(headers: Record<string, string>) {
    const response = await getAuth().handler(
      new Request(`${base}/.auth/api/v1/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: base,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ email: seed.email, password: PASSWORD }),
      }),
    )
    expect(response.status).toBe(200)
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ")
  }

  /** The user's sessions, as they are 2 days after the last extension: the next read extends them. */
  const ageSessions = () =>
    getSystemDb()
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() + 28 * 86_400_000) })
      .where(eq(sessions.userId, seed.userId))

  const place = () =>
    getSystemDb()
      .select()
      .from(userLastSignIn)
      .where(eq(userLastSignIn.userId, seed.userId))

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    seed = await seedOrg()
    // setup-evlog turns evlog off; the failed write's event goes to the global drain.
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
      drain: (ctx) => {
        events.push(ctx.event as Record<string, unknown>)
      },
    })
  })

  afterAll(async () => {
    initLogger({ enabled: false })
    await asOwner(
      `DROP TRIGGER IF EXISTS ${failing} ON public.user_last_sign_in; DROP FUNCTION IF EXISTS ${failing}()`,
    )
    if (seed) await cleanupSeededOrg(seed)
  })

  it("keeps the time, country, city and rounded coordinates of a sign-in", async () => {
    const before = Date.now()
    // Cloudflare sends UTF-8; a Request reads each byte as one character.
    await signIn({
      "cf-ipcountry": "BR",
      "cf-ipcity": Buffer.from("São Paulo", "utf8").toString("latin1"),
      "cf-iplatitude": "-23.55052",
      "cf-iplongitude": "-46.63331",
    })

    const [row] = await place()
    expect(row).toMatchObject({
      country: "BR",
      city: "São Paulo",
      latitude: -23.6,
      longitude: -46.6,
    })
    expect(row?.signedInAt?.getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(row?.placeRecordedAt).toEqual(row?.signedInAt)
  })

  it("replaces the place with nulls when the next sign-in has no headers", async () => {
    const [first] = await place()
    await signIn({})

    const rows = await place()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      country: null,
      city: null,
      latitude: null,
      longitude: null,
    })
    expect(rows[0]?.signedInAt?.getTime()).toBeGreaterThanOrEqual(
      first?.signedInAt?.getTime() ?? 0,
    )
  })

  it("keeps no country for an unknown country or Tor", async () => {
    for (const country of ["XX", "T1"]) {
      await signIn({ "cf-ipcountry": country, "cf-ipcity": "Somewhere" })
      expect((await place())[0]).toMatchObject({
        country: null,
        city: "Somewhere",
      })
    }
  })

  it("replaces the place, not the sign-in time, when a session is extended", async () => {
    const cookie = await signIn({ "cf-ipcountry": "NZ", "cf-ipcity": "Napier" })
    const [signedIn] = await place()
    const read = (city: string) =>
      getAuth().api.getSession({
        headers: new Headers({
          cookie,
          "cf-ipcountry": "FJ",
          "cf-ipcity": city,
          "cf-iplatitude": "-18.14161",
          "cf-iplongitude": "178.44149",
        }),
      })

    // Not a day since the last extension: no write.
    await read("Nadi")
    expect(await place()).toEqual([signedIn])

    await ageSessions()
    const before = Date.now()
    await read("Suva")
    const [extended] = await place()
    expect(extended).toEqual({
      userId: seed.userId,
      signedInAt: signedIn?.signedInAt,
      country: "FJ",
      city: "Suva",
      latitude: -18.1,
      longitude: 178.4,
      placeRecordedAt: expect.any(Date),
    })
    expect(extended?.placeRecordedAt.getTime()).toBeGreaterThanOrEqual(
      before - 1000,
    )
    // One write for the day.
    await read("Nadi")
    expect(await place()).toEqual([extended])

    // A change of the active organization updates the session too.
    const changed = await getAuth().handler(
      new Request(`${base}/.auth/api/v1/auth/organization/set-active`, {
        method: "POST",
        headers: {
          cookie,
          origin: base,
          "content-type": "application/json",
          "cf-ipcountry": "AU",
        },
        body: JSON.stringify({ organizationId: seed.orgId }),
      }),
    )
    expect(changed.status).toBe(200)
    expect(await place()).toEqual([extended])
  })

  it("keeps the place when the request that extends the session has none", async () => {
    const cookie = await signIn({ "cf-ipcountry": "NZ", "cf-ipcity": "Napier" })
    const rows = await place()
    await ageSessions()
    const session = await getAuth().api.getSession({
      headers: new Headers({ cookie, "cf-ipcountry": "XX" }),
    })
    // The session is extended.
    expect(session?.session.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 29 * 86_400_000,
    )
    expect(await place()).toEqual(rows)
  })

  it("takes the place of a page request with the session cookie, and of no other request that extends the session", async () => {
    const cookie = await signIn({ "cf-ipcountry": "NZ", "cf-ipcity": "Napier" })
    const rows = await place()
    const token = async () => {
      const [session] = await getSystemDb()
        .select()
        .from(sessions)
        .where(eq(sessions.userId, seed.userId))
        .orderBy(desc(sessions.createdAt))
        .limit(1)
      return session
    }
    const bearer = { authorization: `Bearer ${(await token())?.token}` }
    const app = createApp()
    /** A request from a data center, at a time when the session is due. */
    const request = async (path: string, headers: Record<string, string>) => {
      await ageSessions()
      await app.request(`${base}${path}`, {
        headers: { ...headers, "cf-ipcountry": "FJ", "cf-ipcity": "Suva" },
      })
      // The session is extended each time: only the place differs.
      expect((await token())?.expiresAt.getTime()).toBeGreaterThan(
        Date.now() + 29 * 86_400_000,
      )
    }

    await request("/mcp", bearer)
    expect(await place()).toEqual(rows)
    await request("/.auth/api/v1/auth/get-session", bearer)
    expect(await place()).toEqual(rows)
    await request("/mcp", { cookie })
    expect(await place()).toEqual(rows)

    await request(`/${seed.orgSlug}`, { cookie })
    expect(await place()).toMatchObject([{ country: "FJ", city: "Suva" }])
  })

  it("gives a place to a user with no recorded sign-in", async () => {
    const cookie = await signIn({})
    await getSystemDb()
      .delete(userLastSignIn)
      .where(eq(userLastSignIn.userId, seed.userId))
    await ageSessions()
    await getAuth().api.getSession({
      headers: new Headers({ cookie, "cf-ipcountry": "FJ" }),
    })
    expect(await place()).toMatchObject([{ signedInAt: null, country: "FJ" }])
  })

  it("signs the user in when the write fails, and logs no place", async () => {
    await asOwner(
      `CREATE FUNCTION ${failing}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = 'P0001'; END $$;
       CREATE TRIGGER ${failing} BEFORE INSERT OR UPDATE ON public.user_last_sign_in
         FOR EACH ROW WHEN (NEW.user_id = '${seed.userId}') EXECUTE FUNCTION ${failing}()`,
    )
    try {
      await signIn({ "cf-ipcountry": "NZ", "cf-ipcity": "Wellington" })
    } finally {
      await asOwner(
        `DROP TRIGGER ${failing} ON public.user_last_sign_in; DROP FUNCTION ${failing}()`,
      )
    }

    expect((await place())[0]?.country).not.toBe("NZ")
    const logged = events.filter((event) => event.step === "auth.last-sign-in")
    expect(logged).toEqual([
      expect.objectContaining({
        level: "error",
        message: "Last sign-in: recording the place failed",
        userId: seed.userId,
        sqlState: "P0001",
      }),
    ])
    // The event names no place.
    expect(JSON.stringify(logged)).not.toMatch(/NZ|Wellington/)
  })

  it("does not throw when the user is gone", async () => {
    await expect(
      recordLastSignIn(
        { userId: `user_gone_${suffix}`, createdAt: new Date() },
        null,
      ),
    ).resolves.toBeUndefined()
  })
})
