import { rmSync } from "node:fs"

import { and, eq } from "drizzle-orm"
import { initLogger } from "evlog"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../test/db.js"
import type { AppEnv } from "../app/env.js"
import { withNetworkOrgContext } from "../auth/withAuth.js"
import { parseEnv } from "../config/env.js"
import { closeDb, getSystemDb, withOrgDbContext } from "../db/client.js"
import {
  type CrmMilestone,
  crmIntakeOutbox,
} from "../db/schema/crm_intake_outbox.js"
import { mcpQueryPlaces } from "../db/schema/mcp_query_places.js"
import { organizationMcpQueries } from "../db/schema/organization-mcp-queries.js"
import { workspaces } from "../db/schema/workspaces.js"
import type { WorkspaceRevision } from "../domain/workspaces/revision.js"
import { migrateKnowledgeStore } from "../knowledge-store/migrate.js"
import { generateObjectId } from "../lib/id.js"
import { startClickHouse, userUrl } from "../test/clickhouse.js"
import { gitRepository, servePlaneHead } from "../test/knowledge-plane.js"
import { organizationQueryCounter } from "./organization-queries.js"
import { mcpQueryCounter } from "./query-places.js"
import { registerMcpTools } from "./tools.js"
import { handleMcpTransportRequest } from "./transport.js"

// The MCP milestones of a user for the CRM (CTX-1991), through the real
// transport, tool registry and tools: the handshake records `mcp-connected`;
// the first successful call of a tool that answers from a Workspace's
// content records `first-mcp-query`, the moment the user is Active. A
// discovery or meta tool records nothing. Each successful call of such a tool
// also counts for its organization and at the place of its request (CTX-2167).
// Postgres and ClickHouse are real.
const repository = gitRepository({
  "knowledge/runbooks/deploy.md": "# Deploy\n\nRun the pipeline.\n",
})

describe("MCP milestones for the CRM (Postgres + ClickHouse)", () => {
  let seed: SeededOrg
  let app: Hono<AppEnv>
  let clickHouse: Awaited<ReturnType<typeof startClickHouse>>
  const city = `Testville ${generateObjectId("city")}`
  /** The credential of the calls: the user's OAuth client, or the organization's key. */
  let credential: "user" | "organization-key" = "user"

  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required: run pnpm db:migrate first")
    initLogger({
      env: { service: "ctxpipe-backend", environment: "test" },
      pretty: false,
    })
    seed = await seedOrg()
    clickHouse = await startClickHouse()
    const knowledgeUrl = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(knowledgeUrl, {
      reader: "reader-test",
      writer: "writer-test",
    })
    vi.stubEnv(
      "CLICKHOUSE_URL",
      userUrl(knowledgeUrl, "ctxpipe_reader", "reader-test"),
    )
    // One Workspace that the knowledge plane serves.
    const workspaceId = generateObjectId("ws")
    const revision: WorkspaceRevision = {
      workspaceId,
      generation: 1,
      remote: { url: repository.url, connectionId: null },
      defaultBranch: "main",
      sha: repository.sha,
      access: "read",
    }
    await withOrgDbContext(seed.orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId: seed.orgId,
        slug: "handbook",
        displayName: "Handbook",
        workspaceRepositoryUrl: `${repository.url}#crm`,
        desiredDefaultBranch: "main",
        activeProjectionSha: repository.sha,
        activeRevision: revision,
      }),
    )
    await servePlaneHead({
      orgId: seed.orgId,
      workspaceId,
      tip: repository.sha,
    })
    // Only hosted production records milestones.
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("CRM_INTAKE_URL", "https://crm.example.test/intake/v1/contacts")

    app = new Hono<AppEnv>()
    app.use(contextStorage())
    app.use(evlog())
    app.use("*", async (c, next) => {
      c.set("env", parseEnv(process.env))
      if (credential === "user") {
        c.set("user", { id: seed.userId } as AppEnv["Variables"]["user"])
        c.set("session", { id: "sess_crm" } as AppEnv["Variables"]["session"])
        // An OAuth client of one organization, as in production.
        c.set("oauthReferenceId", seed.orgId)
        c.set("oauthClientId", "client_crm")
        c.set("orgApiKey", null)
      } else {
        c.set("user", null)
        c.set("session", null)
        c.set("orgApiKey", { id: "key_crm", orgId: seed.orgId } as NonNullable<
          AppEnv["Variables"]["orgApiKey"]
        >)
      }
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
    await getSystemDb()
      .delete(mcpQueryPlaces)
      .where(eq(mcpQueryPlaces.city, city))
    if (seed) {
      await withOrgDbContext(seed.orgId, (db) =>
        db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId)),
      )
      // The outbox rows go with the user.
      await cleanupSeededOrg(seed)
    }
    await clickHouse?.stop()
    rmSync(repository.url, { recursive: true, force: true })
    await closeDb()
  })

  function call(method: string, params: Record<string, unknown>) {
    return app.request("http://backend.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        // As Cloudflare sends them.
        "cf-ipcountry": "NZ",
        "cf-ipcity": city,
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

  /** The written count of the seeded organization, over all hours. */
  async function organizationQueries() {
    await organizationQueryCounter.write()
    const rows = await withOrgDbContext(seed.orgId, (db) =>
      db.select().from(organizationMcpQueries),
    )
    return rows.reduce((sum, row) => sum + row.queries, 0)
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
        payload: null,
        occurredAt: expect.any(Date),
      }),
    )
  })

  it("records first-mcp-query at the first successful read of a Workspace, not at discovery or a failed read", async () => {
    const tool = async (name: string, args: Record<string, unknown>) =>
      (
        await call("tools/call", {
          name,
          arguments: { org: seed.orgSlug, ...args },
        })
      ).text()

    // Discovery and meta tools succeed, and record nothing.
    expect(await tool("list_workspaces", {})).toContain("handbook")
    expect(await tool("list_files", { path: "knowledge" })).toContain(
      "knowledge/runbooks/deploy.md",
    )
    // A failed read records nothing.
    expect(
      await tool("read_file", { ref: "knowledge/runbooks/missing.md" }),
    ).toContain('"isError":true')

    const readAt = Date.now()
    expect(
      await tool("read_file", { ref: "knowledge/runbooks/deploy.md" }),
    ).toContain("Run the pipeline.")
    await vi.waitFor(async () =>
      expect(await milestone("first-mcp-query")).toMatchObject({
        sentAt: null,
        payload: null,
        occurredAt: expect.any(Date),
      }),
    )
    // The time is the successful read's. A record at an earlier call would
    // have an earlier time, and its row would stop this one.
    const row = await milestone("first-mcp-query")
    expect(row?.occurredAt?.getTime()).toBeGreaterThanOrEqual(readAt)

    // The same condition counts each call for its organization and at its
    // place: the read above and this one, and none of the other calls.
    await tool("read_file", { ref: "knowledge/runbooks/deploy.md" })
    await mcpQueryCounter.write()
    expect(await organizationQueries()).toBe(2)
    const places = await getSystemDb()
      .select()
      .from(mcpQueryPlaces)
      .where(eq(mcpQueryPlaces.city, city))
    expect(places.map((place) => place.country)).toContain("NZ")
    // Two rows when the hour ends between the two reads.
    expect(places.reduce((sum, place) => sum + place.queries, 0)).toBe(2)

    // A call with an organization API key has no user, and counts too. This
    // one names no org: the key has only one.
    credential = "organization-key"
    const read = await call("tools/call", {
      name: "read_file",
      arguments: { ref: "knowledge/runbooks/deploy.md" },
    })
    expect(await read.text()).toContain("Run the pipeline.")
    expect(await organizationQueries()).toBe(3)
  })
})
