import { createHmac } from "node:crypto"

import { OpenAPIHono } from "@hono/zod-openapi"
import { sql } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb } from "../../../db/client.js"
import { connectionDirectory } from "../../../db/schema/connections.js"
import { encryptConnectionSecret } from "../../../lib/connection-secrets.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const key = "granola-hook-key"
const secretOf = (value: string) =>
  `whsec_${Buffer.from(value).toString("base64")}`
let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>
let connectionId: string
let revokedId: string
let otherId: string

async function post(
  input: {
    event?: string
    connection?: string
    signedWith?: string
    ageSeconds?: number
    body?: string
    headers?: Record<string, string>
  } = {},
) {
  // Loaded after DATABASE_URL is checked: the OpenWorkflow client connects on import.
  const { registerGranolaWebhookRoute } = await import("./granola.js")
  const app = new OpenAPIHono<AppEnv>()
  app.use(contextStorage())
  app.use("*", async (c, next) => {
    c.set("env", env)
    c.set("log", createTestLogger())
    await next()
  })
  registerGranolaWebhookRoute(app)
  const event = input.event ?? "note.edited"
  // The spaces prove that the route signs the raw body, not a new JSON text.
  const body = `{ "event_type":  "${event}", "note_id": "not_00000000000001" }`
  const timestamp = String(
    Math.floor(Date.now() / 1000) - (input.ageSeconds ?? 0),
  )
  const signature = createHmac("sha256", input.signedWith ?? key)
    .update(`msg_1.${timestamp}.${body}`)
    .digest("base64")
  return app.request(
    `/api/v1/webhook/granola/${input.connection ?? connectionId}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": "msg_1",
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
        ...input.headers,
      },
      body: input.body ?? body,
    },
  )
}

async function sourceRuns() {
  const result = await getSystemDb().execute(
    sql`select input->>'connectionId' as "connectionId", input->'event' as "event", available_at as "availableAt" from openworkflow.workflow_runs where workflow_name = 'workspace-sources-sync' and input->>'orgId' = ${seed.orgId} order by created_at`,
  )
  return result.rows as Array<{
    connectionId: string
    event: unknown
    availableAt: Date
  }>
}

async function addConnection(
  status: "installed" | "revoked",
  webhookSecretEnc = encryptConnectionSecret(secretOf(key), env),
) {
  const id = await seed.addConnection("granola", {
    workspaceName: "Acme",
    apiKeyEnc: encryptConnectionSecret("key", env),
    status,
    webhookSecretEnc,
  })
  await getSystemDb()
    .insert(connectionDirectory)
    .values({ connectionId: id, orgId: seed.orgId, type: "granola" })
  return id
}

describe("Granola webhook to Workspace sources (Postgres)", () => {
  beforeAll(async () => {
    seed = await seedSourcesOrg("granola_hook")
    env = parseEnv(process.env)
    connectionId = await addConnection("installed")
    revokedId = await addConnection("revoked")
    otherId = await addConnection(
      "installed",
      encryptConnectionSecret(secretOf("another-hook-key"), env),
    )
  })
  afterEach(async () => {
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seed.orgId}`,
    )
  })
  afterAll(async () => {
    await getSystemDb().execute(
      sql`delete from connection_directory where org_id = ${seed.orgId}`,
    )
    await seed.cleanup()
    const { closeOpenWorkflowClient } =
      await import("../../../openworkflow/client.js")
    await closeOpenWorkflowClient()
  })

  it.each([
    ["a wrong signature", { signedWith: "not-the-key" }],
    ["a changed body", { body: '{"event_type":"x"}' }],
    ["an old timestamp", { ageSeconds: 6 * 60 }],
    ["no signature", { headers: { "webhook-signature": "" } }],
    [
      "a signature that is not base64",
      { headers: { "webhook-signature": "v1,not a signature" } },
    ],
    ["an unknown connection", { connection: "con_unknown" }],
  ])("refuses a delivery with %s", async (_name, input) => {
    expect((await post(input)).status).toBe(401)
    expect(await sourceRuns()).toEqual([])
  })

  it("refuses the secret of another connection", async () => {
    expect((await post({ connection: otherId })).status).toBe(401)
    expect(
      (await post({ connection: otherId, signedWith: "another-hook-key" }))
        .status,
    ).toBe(200)
  })

  it("refuses a delivery whose secret does not decrypt", async () => {
    const good = encryptConnectionSecret(secretOf(key), env)
    const broken = await addConnection(
      "installed",
      `${good.slice(0, -8)}AAAAAAAA`,
    )
    expect((await post({ connection: broken })).status).toBe(401)
  })

  it.each(["webhook.test", "note.other"])(
    "acks %s without a sync",
    async (event) => {
      expect((await post({ event })).status).toBe(200)
      expect(await sourceRuns()).toEqual([])
    },
  )

  it("acks a delivery for a revoked connection without a sync", async () => {
    expect((await post({ connection: revokedId })).status).toBe(200)
    expect(await sourceRuns()).toEqual([])
  })

  it("queues one full sync at the end of the window for many events", async () => {
    for (const event of [
      "note.generated",
      "note.edited",
      "note.access_granted",
    ])
      expect((await post({ event })).status).toBe(200)
    const runs = await sourceRuns()
    expect(runs).toHaveLength(1)
    // The run holds no event, so no note id is stored.
    expect(runs[0]).toMatchObject({ connectionId, event: null })
    const windowMs = 10 * 60 * 1000
    expect(new Date(runs[0]?.availableAt ?? 0).getTime() % windowMs).toBe(0)
  })
})
