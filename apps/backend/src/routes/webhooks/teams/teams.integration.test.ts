import { createHash } from "node:crypto"

import { OpenAPIHono } from "@hono/zod-openapi"
import { eq, sql } from "drizzle-orm"
import { initLogger } from "evlog"
import { evlog } from "evlog/hono"
import { contextStorage } from "hono/context-storage"
import { generateKeyPair } from "jose"
import { http, HttpResponse } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../../test/msw.js"
import { recordSpans } from "../../../../test/spans.js"
import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb, initDb, withOrgDbContext } from "../../../db/client.js"
import { verifications } from "../../../db/schema/auth.js"
import {
  connectionDirectory,
  connections,
} from "../../../db/schema/connections.js"
import {
  bindMicrosoftTeam,
  deleteMicrosoftConnection,
  saveMicrosoftConnection,
} from "../../../models/microsoft-connector.js"
import { BetterAuthSpanFilter } from "../../../observability/betterAuthSpanFilter.js"
import { backendOtelMiddleware } from "../../../observability/http.js"
import { flushEvlog, initEvlog } from "../../../observability/logger.js"
import { tracedOutgoingFetch } from "../../../observability/otel.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import {
  fakeTeams,
  MENTION,
  OTHER_TENANT,
  PLANS,
  ROOT,
  SERVICE_URL,
  SHOP_TEAM,
  SHOP_THREAD_ID,
  TEAMS_ENV,
  TENANT,
} from "../../../test/teams.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const server = useMswServer()
const spans = recordSpans()
type Seed = Awaited<ReturnType<typeof seedSourcesOrg>>
type Fake = Awaited<ReturnType<typeof fakeTeams>>

const THREAD = `${PLANS};messageid=${ROOT}`

describe("Teams bot endpoint (Postgres + msw)", () => {
  let seed: Seed
  let otherSeed: Seed
  let fake: Fake
  const logged: unknown[] = []
  let webhooks: typeof import("../../webhooks.js")

  async function send(input: {
    body?: unknown
    token?: string | null
    env?: Record<string, string>
  }) {
    const env = parseEnv({ ...process.env, ...(input.env ?? TEAMS_ENV) })
    const app = new OpenAPIHono<AppEnv>()
    app.use(contextStorage())
    app.use("*", async (c, next) => {
      c.set("env", env)
      const logger = createTestLogger()
      c.set(
        "log",
        new Proxy(logger, {
          get: (target, name, receiver) => {
            const value = Reflect.get(target, name, receiver)
            return typeof value === "function"
              ? (...args: unknown[]) => {
                  logged.push([
                    name,
                    ...args.map((arg) =>
                      String(
                        arg instanceof Error ? arg.stack : JSON.stringify(arg),
                      ),
                    ),
                  ])
                  return value.apply(target, args)
                }
              : value
          },
        }),
      )
      await next()
    })
    webhooks.registerWebhookRoutes(app)
    const token =
      input.token === undefined ? await fake.requestToken() : input.token
    return app.request("http://backend.test/api/v1/webhook/teams", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body:
        typeof input.body === "string"
          ? input.body
          : JSON.stringify(input.body ?? fake.activity()),
    })
  }

  async function connect(as: Seed, tenantId = TENANT, team = SHOP_THREAD_ID) {
    const account = {
      tenantId,
      accountId: `person-of-${as.orgId}`,
      name: "Robin Lee",
    }
    const saved = await saveMicrosoftConnection({
      type: "teams",
      orgId: as.orgId,
      env: parseEnv(process.env),
      account,
      tokens: {
        accessToken: "secret-access-1",
        refreshToken: "secret-refresh-1",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })
    if (!saved.ok) throw new Error(saved.reason)
    const key = { orgId: as.orgId, connectionId: saved.connectionId }
    const bound = await bindMicrosoftTeam(
      key,
      { id: SHOP_TEAM, threadId: team, name: "Web Shop" },
      account,
    )
    return { ...key, bound }
  }

  /** The jobs of both organizations, with their whole input. */
  const jobs = async () =>
    (
      await getSystemDb().execute(
        sql`select input from openworkflow.workflow_runs where workflow_name = 'teams-mention-agent' and input->>'orgId' in (${seed.orgId}, ${otherSeed.orgId}) order by created_at`,
      )
    ).rows.map((row) => row.input as Record<string, unknown>)

  const answers = () =>
    vi.waitFor(() => {
      expect(fake.state.writes.length).toBeGreaterThan(0)
      return fake.state.writes
    })

  beforeAll(async () => {
    seed = await seedSourcesOrg("teams_a")
    otherSeed = await seedSourcesOrg("teams_b")
    // The OpenWorkflow client connects on import, after DATABASE_URL is checked.
    webhooks = await import("../../webhooks.js")
  })
  beforeEach(async () => {
    fake = await fakeTeams()
    server.use(...fake.handlers)
    logged.length = 0
  })
  const clean = async () => {
    for (const { orgId } of [seed, otherSeed]) {
      await getSystemDb().execute(
        sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${orgId}`,
      )
      await withOrgDbContext(orgId, (db) =>
        db.delete(connections).where(eq(connections.orgId, orgId)),
      )
      await getSystemDb()
        .delete(connectionDirectory)
        .where(eq(connectionDirectory.orgId, orgId))
    }
  }
  afterEach(clean)
  afterAll(async () => {
    await otherSeed.cleanup()
    // The cleanup closes the pool.
    initDb(process.env.DATABASE_URL ?? "")
    await seed.cleanup()
    const { closeOpenWorkflowClient } =
      await import("../../../openworkflow/client.js")
    await closeOpenWorkflowClient()
  })

  it("starts one capture job for a mention, also when Teams sends it again", async () => {
    const { connectionId } = await connect(seed)

    const statuses = [(await send({})).status, (await send({})).status]

    expect(statuses).toEqual([200, 200])
    const [job, ...others] = await jobs()
    expect(others).toEqual([])
    expect(job).toMatchObject({
      orgId: seed.orgId,
      connectionId,
      teamId: SHOP_TEAM,
      channelId: PLANS,
      rootId: ROOT,
      mentionId: MENTION,
    })
    // The job has only ids: no text, and no name of a person.
    expect(JSON.stringify(job)).not.toMatch(/private-words|Sam Park/)
    // A new mention in the same thread is a new job.
    await send({ body: fake.activity({ id: "1796119600000" }) })
    expect(await jobs()).toHaveLength(2)
  })

  describe("a request that Microsoft did not send to this bot", () => {
    const now = () => Math.floor(Date.now() / 1000)
    it.each<[string, () => Promise<string | null>, number]>([
      ["has no token", async () => null, 401],
      [
        "has a wrong signature",
        async () =>
          fake.requestToken(
            {},
            { signWith: (await generateKeyPair("RS256")).privateKey },
          ),
        401,
      ],
      [
        "has an old token",
        () => fake.requestToken({ nbf: now() - 9000, exp: now() - 400 }),
        401,
      ],
      [
        "is for another bot",
        () =>
          fake.requestToken({ aud: "aaaaaaaa-bbbb-4ccc-8ddd-0000000000ff" }),
        401,
      ],
      [
        "has another issuer",
        () => fake.requestToken({ iss: "https://sts.windows.net/x/" }),
        401,
      ],
      [
        "comes through another channel of the bot",
        () => fake.requestToken({}, { kid: "direct" }),
        401,
      ],
      [
        "has no service URL in its token",
        () => fake.requestToken({ serviceurl: undefined }),
        401,
      ],
      [
        "has another service URL in its token",
        () =>
          fake.requestToken({
            serviceurl: "https://smba.trafficmanager.net/amer/",
          }),
        403,
      ],
    ])("%s: refused, and nothing is left", async (_, token, status) => {
      await connect(seed)
      const response = await send({ token: await token() })
      expect(response.status).toBe(status)
      expect(await jobs()).toEqual([])
      expect(fake.state.writes).toEqual([])
      expect(JSON.stringify(logged)).not.toMatch(/private-words|Sam Park/)
    })

    it("names a service URL that is not of Teams, also with the same one in the token", async () => {
      await connect(seed)
      for (const serviceUrl of [
        "https://evil.example/emea/",
        "https://smba.trafficmanager.net.evil.example/",
        "http://smba.trafficmanager.net/emea/",
        "https://user@smba.trafficmanager.net/emea/",
      ]) {
        const response = await send({
          token: await fake.requestToken({ serviceurl: serviceUrl }),
          body: fake.activity({ extra: { serviceUrl } }),
        })
        expect(response.status).toBe(403)
      }
      expect(await jobs()).toEqual([])
      expect(fake.state.writes).toEqual([])
    })
  })

  it("accepts the claim name of the documentation", async () => {
    await connect(seed)
    const token = await fake.requestToken({
      serviceurl: undefined,
      serviceUrl: SERVICE_URL,
    })
    expect((await send({ token })).status).toBe(200)
    expect(await jobs()).toHaveLength(1)
  })

  it("refuses a body that is too large, and a body that is not JSON", async () => {
    expect((await send({ body: "x".repeat(1024 * 1024 + 1) })).status).toBe(413)
    expect((await send({ body: "not json" })).status).toBe(400)
  })

  it("leaves nothing of a message with no mention", async () => {
    await connect(seed)
    const before = await getSystemDb().execute(
      sql`select (select count(*) from openworkflow.workflow_runs) as runs, (select count(*) from connection_directory) as rows`,
    )
    const requests = fake.state.requests.length

    const plain = await send({ body: fake.activity({ mentions: false }) })
    // A mention of a person is no mention of the bot.
    const person = await send({
      body: fake.activity({
        extra: {
          entities: [{ type: "mention", mentioned: { id: "29:person" } }],
        },
      }),
    })

    expect([plain.status, person.status]).toEqual([200, 200])
    expect(await plain.text()).toBe("{}")
    const after = await getSystemDb().execute(
      sql`select (select count(*) from openworkflow.workflow_runs) as runs, (select count(*) from connection_directory) as rows`,
    )
    expect(after.rows).toEqual(before.rows)
    expect(fake.state.requests.length).toBe(requests)
    expect(fake.state.writes).toEqual([])
    const traces = JSON.stringify(
      spans
        .finishedSpans()
        .map((span) => [span.name, span.attributes, span.events]),
    )
    for (const text of [JSON.stringify(logged), traces])
      expect(text).not.toMatch(/private-words|Sam Park|shopPlans/)
  })

  it("leaves no log and no span of a message with no mention, also when it reads the keys", async () => {
    const exported: string[] = []
    server.use(
      http.post("http://127.0.0.1:4318/v1/logs", async ({ request }) => {
        exported.push(JSON.stringify(await request.json()))
        return HttpResponse.json({})
      }),
    )
    // The log of development prints too.
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "http://127.0.0.1:4318")
    const printed = vi.spyOn(console, "log").mockImplementation(() => {})
    // The fetch of the server, which makes a span for each request.
    const original = globalThis.fetch
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        tracedOutgoingFetch(original, input, init),
      )
    // The keys of an earlier request are too old now.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 13 * 3_600_000 })
    initEvlog()
    try {
      // The middleware of the server, in its order (`app/app.ts`).
      const app = new OpenAPIHono<AppEnv>()
      app.use(contextStorage())
      app.use("*", backendOtelMiddleware())
      app.use(evlog())
      app.use("*", async (c, next) => {
        c.set("env", parseEnv({ ...process.env, ...TEAMS_ENV }))
        await next()
      })
      webhooks.registerWebhookRoutes(app)
      const post = async (token: string) => {
        printed.mockClear()
        spans.reset()
        exported.length = 0
        const response = await app.request(
          "http://backend.test/api/v1/webhook/teams",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(fake.activity({ mentions: false })),
          },
        )
        await flushEvlog()
        const kept: string[] = []
        const filter = new BetterAuthSpanFilter({
          onStart: () => {},
          onEnd: (span) => kept.push(span.name),
          shutdown: async () => {},
          forceFlush: async () => {},
        })
        for (const span of spans.finishedSpans()) filter.onEnd(span)
        return {
          status: response.status,
          printed: printed.mock.calls.length,
          exported: exported.length,
          spans: kept.length,
        }
      }

      const token = await fake.requestToken()
      expect(await post(token)).toEqual({
        status: 200,
        printed: 0,
        exported: 0,
        spans: 0,
      })
      expect(
        fetched.mock.calls.filter(([url]) =>
          String(url).startsWith("https://login.botframework.com/"),
        ),
      ).toHaveLength(2)
      // A refused request keeps its record.
      expect(await post("no-token")).toEqual({
        status: 401,
        printed: 1,
        exported: 1,
        spans: 1,
      })
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
      printed.mockRestore()
      fetched.mockRestore()
      initEvlog({ silent: true })
      initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
    }
  })

  it("ignores a private chat, and an event that is no message", async () => {
    await connect(seed)
    const chat = fake.activity({
      extra: {
        conversation: {
          conversationType: "personal",
          id: "a:1",
          tenantId: TENANT,
        },
        channelData: { tenant: { id: TENANT } },
      },
    })
    const removed = fake.activity({
      extra: { type: "installationUpdate", action: "remove" },
    })
    for (const body of [chat, removed])
      expect((await send({ body })).status).toBe(200)
    expect(await jobs()).toEqual([])
    expect(fake.state.writes).toEqual([])
  })

  it("answers one time in a team that nobody connected, and stores only a hash that expires", async () => {
    const body = fake.activity({ id: "1796119700001" })
    // The same request, on two servers at the same time.
    await Promise.all([send({ body }), send({ body })])
    const [answer, ...others] = await answers()
    expect(others).toEqual([])
    expect(answer).toContain(`POST ${THREAD}: This team is not connected`)
    expect(await jobs()).toEqual([])
    const { rows } = await getSystemDb().execute(
      sql`select connection_id from connection_directory where org_id in (${seed.orgId}, ${otherSeed.orgId})`,
    )
    expect(rows).toEqual([])
    const hash = createHash("sha256")
      .update(`${TENANT}/${PLANS}/1796119700001`)
      .digest("hex")
    const kept = await getSystemDb()
      .select()
      .from(verifications)
      .where(eq(verifications.id, `teams-answer:${hash}`))
    expect(kept).toHaveLength(1)
    expect(kept[0]?.expiresAt.getTime()).toBeLessThan(Date.now() + 3_600_001)
    expect(JSON.stringify(kept)).not.toContain(TENANT)
    expect(JSON.stringify(kept)).not.toMatch(/shopPlans|1796119700001/)
  })

  it("never gives a request of one tenant to the organization of another one", async () => {
    await connect(seed, TENANT)
    // The same ids of the team and of the channel, in another tenant.
    await send({
      body: fake.activity({ tenant: OTHER_TENANT, id: "1796119700002" }),
    })
    expect((await answers())[0]).toContain("This team is not connected")
    expect(await jobs()).toEqual([])

    // Two tenants, each with its own organization.
    await connect(otherSeed, OTHER_TENANT)
    await send({ body: fake.activity({ tenant: OTHER_TENANT }) })
    expect((await jobs()).map(({ orgId }) => orgId)).toEqual([otherSeed.orgId])

    // A body that names two tenants is not one of Teams.
    const mixed = fake.activity({ id: "1796119700003" })
    mixed.channelData.tenant.id = OTHER_TENANT
    await send({ body: mixed })
    expect(await jobs()).toHaveLength(1)
  })

  it("gives two teams of one tenant to their own organizations", async () => {
    await connect(seed)
    const other = "19:opsGeneral@thread.tacv2"
    expect((await connect(otherSeed, TENANT, other)).bound).toBe("bound")
    await send({ body: fake.activity({ team: other }) })
    expect((await jobs()).map(({ orgId }) => orgId)).toEqual([otherSeed.orgId])
  })

  it("binds a team to one organization, and to another only after the removal", async () => {
    const first = await connect(seed)
    expect(first.bound).toBe("bound")
    expect((await connect(otherSeed)).bound).toBe("taken")
    await send({})
    expect((await jobs()).map(({ orgId }) => orgId)).toEqual([seed.orgId])

    await deleteMicrosoftConnection({ type: "teams", ...first })
    await send({ body: fake.activity({ id: "1796119700004" }) })
    expect((await answers())[0]).toContain("This team is not connected")
    expect(await jobs()).toHaveLength(1)

    expect((await connect(otherSeed)).bound).toBe("bound")
    await send({ body: fake.activity({ id: "1796119700005" }) })
    expect((await jobs()).at(-1)?.orgId).toBe(otherSeed.orgId)
  })

  it("frees a team when its organization is deleted", async () => {
    await connect(seed)
    // The deletion of an organization takes only the rows of its tables.
    await withOrgDbContext(seed.orgId, (db) =>
      db.delete(connections).where(eq(connections.orgId, seed.orgId)),
    )
    expect((await connect(otherSeed)).bound).toBe("bound")
    await send({})
    expect(await jobs()).toMatchObject([{ orgId: otherSeed.orgId }])
  })

  it("gives one team to one of two organizations that bind it at the same time", async () => {
    const results = await Promise.all([connect(seed), connect(otherSeed)])
    expect(results.map(({ bound }) => bound).sort()).toEqual(["bound", "taken"])
  })

  it("asks for a thread when the mention is in the first post", async () => {
    await connect(seed)
    const id = "1796119700006"
    const body = fake.activity({ id, root: id })
    // The job answers, so a retry gets no second answer, on each server.
    for (const response of [await send({ body }), await send({ body })])
      expect(response.status).toBe(200)
    expect(await jobs()).toMatchObject([{ rootId: id, mentionId: id }])
    expect(fake.state.writes).toEqual([])
  })

  it("answers again when the first answer did not arrive", async () => {
    const body = fake.activity({ id: "1796119700009" })
    fake.state.failures = [{ match: /^POST bot/, status: 400, times: 1 }]
    await send({ body })
    await vi.waitFor(() =>
      expect(
        fake.state.requests.filter((line) => line.startsWith("POST bot")),
      ).toHaveLength(1),
    )
    await vi.waitFor(async () => {
      await send({ body })
      expect(fake.state.writes).toHaveLength(1)
    })
  })

  it("asks for the request again when the job of a connected team cannot start", async () => {
    await connect(seed)
    await send({})
    // A run of another version holds the key, so the start of the job fails.
    await getSystemDb().execute(
      sql`update openworkflow.workflow_runs set version = 'old' where input->>'orgId' = ${seed.orgId}`,
    )
    expect((await send({})).status).toBe(503)
    expect(fake.state.writes).toEqual([])

    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seed.orgId}`,
    )
    expect((await send({})).status).toBe(200)
    expect(await jobs()).toHaveLength(1)
    expect(fake.state.writes).toEqual([])
  })

  it("is off without the settings of the bot", async () => {
    const env = { ...TEAMS_ENV, MICROSOFT_TEAMS_BOT_TENANT_ID: "" }
    expect((await send({ env })).status).toBe(503)
  })
})
