import { and, eq } from "drizzle-orm"
import { initLogger } from "evlog"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import type { AppEnv } from "../app/env.js"
import { withNetworkOrgContext } from "../auth/withAuth.js"
import { closeDb, getSystemDb } from "../db/client.js"
import {
  type CrmMilestone,
  crmIntakeOutbox,
} from "../db/schema/crm_intake_outbox.js"
import { registerMcpTools } from "./tools.js"
import { handleMcpTransportRequest } from "./transport.js"

// The MCP milestones of a user for the CRM (CTX-1991), through the real
// transport and tool registry: the handshake records `mcp-connected`, and the
// first successful tool call records `first-mcp-query`.
describe("MCP milestones for the CRM (Postgres)", () => {
  let seed: SeededOrg
  let app: Hono<AppEnv>

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
    })
    seed = await seedOrg()
    // Only hosted production records milestones.
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("CRM_INTAKE_URL", "https://crm.example.test/intake/v1/contacts")

    app = new Hono<AppEnv>()
    app.use(contextStorage())
    app.use(evlog())
    app.use("*", async (c, next) => {
      c.set("env", {
        AUTH_BASE_URL: "https://localhost:3000",
      } as AppEnv["Variables"]["env"])
      c.set("user", { id: seed.userId } as AppEnv["Variables"]["user"])
      c.set("session", { id: "sess_crm" } as AppEnv["Variables"]["session"])
      // An OAuth client of one organization, as in production.
      c.set("oauthReferenceId", seed.orgId)
      c.set("oauthClientId", "client_crm")
      c.set("orgApiKey", null)
      c.set("personalApiKeyId", null)
      c.set("orgSlug", seed.orgSlug)
      c.set("orgId", seed.orgId)
      await next()
    })
    app.use("*", withNetworkOrgContext)
    app.post("/mcp", (c) => handleMcpTransportRequest(c, registerMcpTools))
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    // The outbox rows go with the user.
    if (seed) await cleanupSeededOrg(seed)
    await closeDb()
  })

  function call(method: string, params: Record<string, unknown>) {
    return app.request("http://backend.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })
  }

  /** The row of a milestone of the seeded user, if any. */
  async function milestone(event: CrmMilestone) {
    const [row] = await getSystemDb()
      .select()
      .from(crmIntakeOutbox)
      .where(
        and(
          eq(crmIntakeOutbox.userId, seed.userId),
          eq(crmIntakeOutbox.source, event),
        ),
      )
    return row
  }

  it("records mcp-connected at the handshake", async () => {
    const response = await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "crm-test", version: "1.0.0" },
    })
    expect(response.status).toBe(200)
    await vi.waitFor(async () =>
      expect(await milestone("mcp-connected")).toMatchObject({
        sentAt: null,
        payload: { occurredAt: expect.any(String) },
      }),
    )
  })

  it("records first-mcp-query at the first successful tool call, not at a failed one", async () => {
    const failed = await call("tools/call", {
      name: "list_workspaces",
      arguments: { org: seed.orgSlug, workspace: "no-such-workspace" },
    })
    expect(await failed.text()).toContain('"isError":true')

    const succeededAt = Date.now()
    const succeeded = await call("tools/call", {
      name: "list_workspaces",
      arguments: { org: seed.orgSlug },
    })
    expect(await succeeded.text()).not.toContain('"isError":true')
    await vi.waitFor(async () =>
      expect(await milestone("first-mcp-query")).toMatchObject({
        sentAt: null,
        payload: { occurredAt: expect.any(String) },
      }),
    )
    // The time is the successful call's: a record at the failed call would
    // have the earlier time, and would stop this one.
    const row = await milestone("first-mcp-query")
    const occurredAt = (row?.payload as { occurredAt: string }).occurredAt
    expect(Date.parse(occurredAt)).toBeGreaterThanOrEqual(succeededAt)
  })
})
