import { createHmac } from "node:crypto"

import { OpenAPIHono } from "@hono/zod-openapi"
import { sql } from "drizzle-orm"
import { contextStorage } from "hono/context-storage"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { AppEnv } from "../../../app/env.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb } from "../../../db/client.js"
import { connectionDirectory } from "../../../db/schema/connections.js"
import { syncConnectionSources } from "../../../domain/workspace-sources/sync.js"
import { encryptConnectionSecret } from "../../../lib/connection-secrets.js"
import { replaceWorkspaceSourceRows } from "../../../models/workspace-sources.js"
import { createLogger, withLogger } from "../../../observability/logger.js"
import { sentrySourceAdapter } from "../../../services/sentry/workspace-source-adapter.js"
import { createTestLogger } from "../../../test/hono-test-logger.js"
import { seedSourcesOrg } from "../../../test/workspace-sources-fixture.js"

const clientSecret = "sentry-client-secret-for-sources"
let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
let env: ReturnType<typeof parseEnv>
let connectionId: string

function app() {
  const hono = new OpenAPIHono<AppEnv>()
  hono.use(contextStorage())
  hono.use("*", async (c, next) => {
    c.set("env", env)
    c.set("log", createTestLogger())
    await next()
  })
  return hono
}

/** The body of an `issue` event, with a part of the documented payload. */
const issueEvent = {
  action: "resolved",
  installation: { uuid: "a8e5d37a-696c-4c54-adb5-b3f28d64c7de" },
  data: { issue: { id: "4501", shortId: "WEB-APP-1A", status: "resolved" } },
  actor: { type: "user", id: 7, name: "Sam Rivera" },
}

async function post(
  input: {
    body?: Record<string, unknown>
    secret?: string
    path?: string
  } = {},
) {
  // Loaded after DATABASE_URL is checked: the OpenWorkflow client connects on import.
  const { registerSentryWebhookRoute } = await import("./sentry.js")
  const hono = app()
  registerSentryWebhookRoute(hono)
  const body = JSON.stringify(input.body ?? issueEvent)
  return hono.request(input.path ?? `/api/v1/webhook/sentry/${connectionId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sentry-hook-resource": "issue",
      "sentry-hook-signature": createHmac(
        "sha256",
        input.secret ?? clientSecret,
      )
        .update(body)
        .digest("hex"),
    },
    body,
  })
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

describe("Sentry webhook routes to Workspace sources (Postgres)", () => {
  beforeAll(async () => {
    seed = await seedSourcesOrg("sentry_hook")
    env = parseEnv(process.env)
    connectionId = await seed.addConnection("sentry", {
      organizationSlug: "acme",
      apiHost: "us.sentry.io",
      apiTokenEnc: encryptConnectionSecret("fixture-api-token", env),
      clientSecretEnc: encryptConnectionSecret(clientSecret, env),
      status: "installed",
    })
    await getSystemDb().insert(connectionDirectory).values({
      connectionId,
      orgId: seed.orgId,
      type: "sentry",
    })
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: await seed.addWorkspace("sn-hook"),
      revision: "e".repeat(40),
      rows: [
        {
          sourceKey: "ci",
          provider: "sentry",
          connectionId,
          scope: { projects: ["web-app"] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })
  })

  afterAll(async () => {
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${seed.orgId}`,
    )
    await getSystemDb().execute(
      sql`delete from connection_directory where org_id = ${seed.orgId}`,
    )
    await seed.cleanup()
    const { closeOpenWorkflowClient } =
      await import("../../../openworkflow/client.js")
    await closeOpenWorkflowClient()
  })

  it("refuses a delivery signed with another secret", async () => {
    expect((await post({ secret: "not-the-secret" })).status).toBe(401)
    expect(await sourceRuns()).toEqual([])
  })

  it("refuses a delivery for an unknown connection", async () => {
    expect(
      (
        await post({
          path: "/api/v1/webhook/sentry/con_unknown",
        })
      ).status,
    ).toBe(401)
  })

  it("refuses a delivery for a connection with a malformed config", async () => {
    const malformedId = await seed.addConnection("sentry", {
      organizationSlug: 42,
      status: "unknown",
    })
    await getSystemDb().insert(connectionDirectory).values({
      connectionId: malformedId,
      orgId: seed.orgId,
      type: "sentry",
    })
    expect(
      (
        await post({
          path: `/api/v1/webhook/sentry/${malformedId}`,
        })
      ).status,
    ).toBe(401)
    expect(await sourceRuns()).toEqual([])
  })

  it("refuses a delivery whose secret does not decrypt, as an unknown connection", async () => {
    const tampered = encryptConnectionSecret(clientSecret, env)
    const brokenId = await seed.addConnection("sentry", {
      organizationSlug: "acme",
      apiHost: "us.sentry.io",
      apiTokenEnc: encryptConnectionSecret("fixture-api-token", env),
      clientSecretEnc: `${tampered.slice(0, -8)}AAAAAAAA`,
      status: "installed",
    })
    await getSystemDb().insert(connectionDirectory).values({
      connectionId: brokenId,
      orgId: seed.orgId,
      type: "sentry",
    })

    const broken = await post({
      path: `/api/v1/webhook/sentry/${brokenId}`,
    })
    const unknown = await post({
      path: "/api/v1/webhook/sentry/con_unknown",
    })

    expect(broken.status).toBe(401)
    expect(await broken.json()).toEqual(await unknown.json())
    expect(await sourceRuns()).toEqual([])
  })

  it.each([
    ["a comment", { comment: "Fixed", issue_id: 4501 }],
    ["an error", { error: { issue_id: "4501" } }],
    ["an installation", { installation: { status: "installed" } }],
  ])(
    "acks %s without a sync, whatever the header says",
    async (_name, data) => {
      // The signature does not cover the header, so the route reads the body.
      const response = await post({ body: { ...issueEvent, data } })
      expect(response.status).toBe(200)
      expect(await sourceRuns()).toEqual([])
    },
  )

  it("acks an issue event of a revoked connection without a sync", async () => {
    const revoked = await seed.addConnection("sentry", {
      organizationSlug: "acme",
      apiHost: "us.sentry.io",
      apiTokenEnc: encryptConnectionSecret("fixture-api-token", env),
      clientSecretEnc: encryptConnectionSecret(clientSecret, env),
      status: "revoked",
    })
    await getSystemDb().insert(connectionDirectory).values({
      connectionId: revoked,
      orgId: seed.orgId,
      type: "sentry",
    })
    const response = await post({ path: `/api/v1/webhook/sentry/${revoked}` })
    expect(response.status).toBe(200)
    expect(await sourceRuns()).toEqual([])
  })

  it("reads and writes nothing of a project that is not selected", async () => {
    const connection = await seed.addConnection("sentry", {
      organizationSlug: "acme",
      apiHost: "us.sentry.io",
      apiTokenEnc: encryptConnectionSecret("fixture-api-token", env),
      clientSecretEnc: encryptConnectionSecret(clientSecret, env),
      status: "installed",
    })
    await getSystemDb().insert(connectionDirectory).values({
      connectionId: connection,
      orgId: seed.orgId,
      type: "sentry",
    })
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId: await seed.addWorkspace("sn-other"),
      revision: "e".repeat(40),
      rows: [
        {
          sourceKey: "errors",
          provider: "sentry",
          connectionId: connection,
          scope: { projects: ["web-app"] },
          status: "ok",
          statusDetail: null,
        },
      ],
    })
    const event = {
      ...issueEvent,
      data: {
        issue: { id: "77", project: { id: "202", slug: "not-selected" } },
      },
    }
    const path = `/api/v1/webhook/sentry/${connection}`

    expect((await post({ path, body: event })).status).toBe(200)
    expect((await post({ path, body: event })).status).toBe(200)

    const runs = await sourceRuns()
    expect(runs.filter((run) => run.connectionId === connection)).toHaveLength(
      1,
    )
    // The sync that the event queued.
    const requests: string[] = []
    const server = setupServer(
      http.get("https://us.sentry.io/api/0/*", ({ request }) => {
        const url = new URL(request.url)
        requests.push(
          `${url.pathname}?project=${url.searchParams.get("project")}`,
        )
        return url.pathname.endsWith("/issues/")
          ? HttpResponse.json([], {
              headers: {
                Link: `<https://us.sentry.io/x/>; rel="next"; results="false"; cursor="0:100:0"`,
              },
            })
          : HttpResponse.json({ id: "101", name: "Web App" })
      }),
    )
    server.listen({ onUnhandledFrame: "error" })
    const files: string[] = []
    try {
      await withLogger(createLogger({ test: "sentry-not-selected" }), () =>
        syncConnectionSources({
          orgId: seed.orgId,
          connectionId: connection,
          env,
          adapter: sentrySourceAdapter,
          write: async (write) => {
            files.push(...write.files.map((file) => file.path))
          },
        }),
      )
    } finally {
      server.close()
    }
    expect(requests).toEqual([
      "/api/0/projects/acme/web-app/?project=null",
      "/api/0/organizations/acme/issues/?project=101",
    ])
    expect(files).toEqual(["sentry/projects/web-app/project.md"])
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'connectionId' = ${connection}`,
    )
  })

  it("queues one sync at the end of the window for many issue events", async () => {
    expect((await post({})).status).toBe(200)
    expect((await post({})).status).toBe(200)
    const runs = await sourceRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ connectionId, event: null })
    const windowMs = 10 * 60 * 1000
    expect(new Date(runs[0]?.availableAt ?? 0).getTime() % windowMs).toBe(0)
    expect(new Date(runs[0]?.availableAt ?? 0).getTime()).toBeGreaterThan(
      Date.now(),
    )
  })
})
