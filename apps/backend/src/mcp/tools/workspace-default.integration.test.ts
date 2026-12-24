import { rmSync } from "node:fs"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { eq } from "drizzle-orm"
import { evlog } from "evlog/hono"
import { Hono } from "hono"
import { contextStorage } from "hono/context-storage"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import type { WorkspaceRevision } from "../../domain/workspaces/revision.js"
import { migrateKnowledgeStore } from "../../knowledge-store/migrate.js"
import { generateObjectId } from "../../lib/id.js"
import { registerMcpRoutes } from "../../routes/mcp.js"
import { startClickHouse, userUrl } from "../../test/clickhouse.js"
import { withTestRequestLogger } from "../../test/hono-test-logger.js"
import { gitRepository, servePlaneHead } from "../../test/knowledge-plane.js"
import { registerMcpReadTools } from "../framework/tool-registry.js"
import { TOOL_ERROR_META_KEY } from "../framework/tool-result.js"
import { followLinksTool } from "./follow-links.js"
import { listFilesTool } from "./list-files.js"
import { readFileTool } from "./read-file.js"

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
// The Workspace repository of "handbook", which the knowledge plane serves.
const repository = gitRepository({
  "knowledge/runbooks/deploy.md": "# Deploy\n\nRun the pipeline.\n",
})
const sha = repository.sha

type ToolResult = {
  isError?: boolean
  structuredContent?: Record<string, unknown>
  content?: Array<{ type: string; text?: string }>
  _meta?: Record<string, unknown>
}

let seed: SeededOrg
let client: Client
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>

function createApp() {
  const app = new Hono<AppEnv>()
  app.use(contextStorage())
  app.use(withTestRequestLogger)
  app.use(evlog())
  app.use("*", async (c, next) => {
    c.set("env", parseEnv(process.env as Record<string, string | undefined>))
    c.set("user", null)
    c.set("session", null)
    c.set("oauthReferenceId", null)
    c.set("oauthClientId", null)
    c.set("orgApiKey", null)
    c.set("personalApiKeyId", null)
    c.set("orgSlug", null)
    c.set("orgId", null)
    await next()
  })
  registerMcpRoutes(app, {
    registerTools: (mcp: McpServer) =>
      registerMcpReadTools(mcp, [readFileTool, listFilesTool, followLinksTool]),
  })
  return app
}

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await client.callTool({
    name,
    arguments: { org: seed.orgSlug, ...args },
  })) as ToolResult
}

function errorCode(result: ToolResult): unknown {
  expect(result.isError).toBe(true)
  return (result._meta?.[TOOL_ERROR_META_KEY] as { code?: string })?.code
}

async function addWorkspace(slug: string): Promise<string> {
  const id = generateObjectId("ws")
  const revision: WorkspaceRevision = {
    workspaceId: id,
    generation: 1,
    remote: { url: repository.url, connectionId: null },
    defaultBranch: "main",
    sha,
    access: "read",
  }
  await withOrgDbContext(seed.orgId, (db) =>
    db.insert(workspaces).values({
      id,
      orgId: seed.orgId,
      slug,
      displayName: slug,
      workspaceRepositoryUrl: `${repository.url}#${suffix}-${slug}`,
      desiredDefaultBranch: "main",
      activeProjectionSha: sha,
      activeRevision: revision,
    }),
  )
  await servePlaneHead({ orgId: seed.orgId, workspaceId: id, tip: sha })
  return id
}

describe("a missing workspace argument (Postgres + MCP SDK Client)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    seed = await seedOrg()
    clickHouse = await startClickHouse()
    const knowledgeUrl = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(knowledgeUrl, {
      reader: "reader-test",
      writer: "writer-test",
    })
    // The backend reads as the reader user, with SELECT only.
    vi.stubEnv(
      "CLICKHOUSE_URL",
      userUrl(knowledgeUrl, "ctxpipe_reader", "reader-test"),
    )
    await addWorkspace("handbook")
    const app = createApp()
    client = new Client({ name: "workspace-default-test", version: "1.0.0" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (url, init) => app.request(String(url), init),
        requestInit: { headers: { "x-api-key": seed.orgApiKey } },
      }),
    )
    await client.listTools()
  })

  afterAll(async () => {
    await client?.close()
    if (!seed) return
    await withOrgDbContext(seed.orgId, (db) =>
      db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId)),
    )
    await cleanupSeededOrg(seed)
    await clickHouse?.stop()
    rmSync(repository.url, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  it("reads a unit and lists files in the only Workspace of the org", async () => {
    const read = await call("read_file", {
      ref: "knowledge/runbooks/deploy.md",
    })
    expect(read.isError).toBeFalsy()
    expect(read.structuredContent).toMatchObject({
      files: [
        {
          ref: "knowledge/runbooks/deploy.md",
          served: { branch: "main", sha },
          content: "# Deploy\n\nRun the pipeline.",
        },
      ],
    })
    const list = await call("list_files", { path: "knowledge" })
    expect(list.isError).toBeFalsy()
    expect(JSON.stringify(list.structuredContent)).toContain(
      "knowledge/runbooks/deploy.md",
    )
  })

  it("does not guess when the org has more than one Workspace, and names the valid values", async () => {
    await addWorkspace("platform")
    for (const [name, args] of [
      ["read_file", { ref: "knowledge/runbooks/deploy.md" }],
      ["list_files", {}],
      ["follow_links", { seeds: ["knowledge/runbooks/deploy.md"] }],
    ] as const) {
      const result = await call(name, args)
      expect(errorCode(result)).toBe("invalid_argument")
      expect(result.content?.[0]?.text).toContain(
        "This call needs workspace. Valid values: handbook, platform.",
      )
    }
    // A named Workspace still reads.
    const named = await call("read_file", {
      workspace: "handbook",
      ref: "knowledge/runbooks/deploy.md",
    })
    expect(named.isError).toBeFalsy()
  })
})
