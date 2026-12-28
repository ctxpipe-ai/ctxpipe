import { OpenAPIHono } from "@hono/zod-openapi"
import { eq } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../../db/client.js"
import { organizations } from "../../../db/schema/auth.js"
import { organizationPlans } from "../../../db/schema/organization-plans.js"
import { billingPlanSignature } from "../../../domain/billing.js"
import { generateObjectId } from "../../../lib/id.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"

const secret = "0123456789abcdef".repeat(4)
const plan = { name: "Blue", sourceLimit: 3, state: "active" } as const
const early = "2026-01-01T00:00:00.000Z"
const late = "2026-01-02T00:00:00.000Z"

let registerWebhookRoutes: typeof import("../../webhooks.js").registerWebhookRoutes
let orgId: string

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  initDb(process.env.DATABASE_URL)
  // The OpenWorkflow client connects on import.
  ;({ registerWebhookRoutes } = await import("../../webhooks.js"))
})

async function createOrganization() {
  const id = generateObjectId("org")
  await getSystemDb().insert(organizations).values({
    id,
    name: "Plans",
    slug: id.toLowerCase(),
    createdAt: new Date(),
  })
  return id
}

const createdIds: string[] = []
beforeEach(async () => {
  orgId = await createOrganization()
  createdIds.push(orgId)
})

afterAll(async () => {
  for (const id of createdIds)
    await getSystemDb().delete(organizations).where(eq(organizations.id, id))
  await closeDb()
})

function createApp(billing: boolean) {
  const env = parseEnv({
    ...process.env,
    BILLING_URL: billing ? "https://billing.example.test" : undefined,
    BILLING_SECRET: billing ? secret : undefined,
  })
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", env)
    c.set("log", createTestLogger())
    await next()
  })
  registerWebhookRoutes(app)
  return app
}

async function put(
  body: unknown,
  options: {
    organizationId?: string
    billing?: boolean
    timestamp?: number
    signature?: string
  } = {},
) {
  const path = `/api/v1/webhook/billing/organizations/${options.organizationId ?? orgId}`
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000))
  const rawBody = JSON.stringify(body)
  const response = await createApp(options.billing ?? true).request(
    `http://backend.test${path}`,
    {
      method: "PUT",
      headers: {
        "x-billing-timestamp": timestamp,
        "x-billing-signature":
          options.signature ??
          billingPlanSignature(secret, {
            timestamp,
            method: "PUT",
            path,
            rawBody,
          }),
      },
      body: rawBody,
    },
  )
  return { status: response.status, body: await response.json() }
}

/** The stored row of the organization, or undefined. */
const storedRow = async () =>
  (
    await withOrgDbContext(orgId, (db) => db.select().from(organizationPlans))
  )[0]

const request = (over: Record<string, unknown> = {}) => ({
  v: 1,
  asOf: early,
  ref: "ref_1",
  plan,
  ...over,
})

describe("PUT /api/v1/webhook/billing/organizations/:id (Postgres)", () => {
  it("answers 404 billing_off when billing is off, and stores nothing", async () => {
    expect(await put(request(), { billing: false })).toMatchObject({
      status: 404,
      body: { code: "billing_off" },
    })
    expect(await storedRow()).toBeUndefined()
  })

  it("answers 404 billing_off also for a body over the limit", async () => {
    const ref = "r".repeat(1024 * 1024)
    expect((await put(request({ ref }), { billing: false })).status).toBe(404)
    expect((await put(request({ ref }))).status).toBe(413)
  })

  it("takes a source limit above 32 bits, and no limit", async () => {
    for (const sourceLimit of [2 ** 31, Number.MAX_SAFE_INTEGER, null])
      expect(
        await put(request({ plan: { ...plan, sourceLimit } })),
      ).toMatchObject({ status: 200, body: { plan: { sourceLimit } } })
  })

  it("stores the plan and answers with it", async () => {
    expect(await put(request())).toEqual({
      status: 200,
      body: { ref: "ref_1", plan, asOf: early },
    })
    expect(await storedRow()).toEqual({
      organizationId: orgId,
      billingRef: "ref_1",
      ...plan,
      asOf: new Date(early),
    })
  })

  it("refuses a bad signature and an old timestamp, and stores nothing", async () => {
    expect((await put(request(), { signature: "0".repeat(64) })).status).toBe(
      401,
    )
    const timestamp = Math.floor(Date.now() / 1000) - 310
    expect((await put(request(), { timestamp })).status).toBe(401)
    expect(await storedRow()).toBeUndefined()
  })

  it("refuses a signed body of another form", async () => {
    for (const over of [
      { v: 2 },
      { asOf: "yesterday" },
      { asOf: "2026-01-01T00:00:00.000100Z" },
      { plan: { ...plan, sourceLimit: -1 } },
      { plan: { ...plan, sourceLimit: 1.5 } },
      { plan: { ...plan, state: "other" } },
      { plan: undefined },
    ])
      expect(await put(request(over))).toMatchObject({
        status: 400,
        body: { code: "invalid_request" },
      })
  })

  it("answers organization_not_found for an unknown organization", async () => {
    expect(
      await put(request(), { organizationId: generateObjectId("org") }),
    ).toMatchObject({ status: 404, body: { code: "organization_not_found" } })
  })

  it("ignores an older asOf, and answers with what is stored", async () => {
    await put(request({ asOf: late }))
    expect(
      await put(request({ ref: "ref_2", plan: { ...plan, name: "Red" } })),
    ).toEqual({ status: 200, body: { ref: "ref_1", plan, asOf: late } })
  })

  it("keeps the first ref also from a request with an older asOf", async () => {
    await put(request({ asOf: late, ref: null }))
    expect(await put(request({ plan: null }))).toEqual({
      status: 200,
      body: { ref: "ref_1", plan, asOf: late },
    })
  })

  it("applies an equal asOf, and a null plan removes the plan", async () => {
    await put(request())
    expect(await put(request({ ref: null, plan: null }))).toEqual({
      status: 200,
      body: { ref: "ref_1", plan: null, asOf: early },
    })
  })

  it("gives one ref to requests at the same time", async () => {
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        put(request({ ref: `ref_${i}`, plan: null })),
      ),
    )
    const refs = new Set(answers.map((answer) => answer.body.ref))
    expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(200))
    expect(refs.size).toBe(1)
    expect([...refs]).toEqual([(await storedRow())?.billingRef])
  })

  it("keeps the row from another organization, and deletes it with its own", async () => {
    const other = await createOrganization()
    createdIds.push(other)
    await put(request())
    expect(
      await withOrgDbContext(other, (db) =>
        db.select().from(organizationPlans),
      ),
    ).toEqual([])
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
    expect(await storedRow()).toBeUndefined()
  })
})
