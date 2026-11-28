import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { seedServedWorkspace } from "../../test/knowledge-search-fixture.js"
import { workspaceChatTools } from "./workspace-chat-tools.js"

/*
 * The knowledge tools of the Workspace chat on real Postgres: a Workspace
 * that the knowledge plane does not serve yet gives the model the cause
 * (`knowledge_not_ready`), not an error.
 */

const sha = "e".repeat(40)
let seed: SeededOrg
let tools: Awaited<ReturnType<typeof workspaceChatTools>>

const run = async (name: string, args: Record<string, unknown>) => {
  const found = tools.find((tool) => tool.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return String(await found.execute(args))
}

describe("the knowledge tools of the Workspace chat before the knowledge plane serves the Workspace", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    // Model settings that reach OpenRouter: the knowledge is still building.
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
    seed = await seedOrg()
    const { workspaceId, revision } = await seedServedWorkspace({
      seed,
      slug: "building",
      sha,
    })
    tools = await workspaceChatTools({
      orgId: seed.orgId,
      workspaceId,
      snapshot: {
        projection: {
          kind: "active",
          revision,
          stores: { index: { kind: "ready" } },
        },
        units: [],
        repositories: [],
      },
    })
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    if (!seed) return
    await withOrgDbContext(seed.orgId, (db) =>
      db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId)),
    )
    await cleanupSeededOrg(seed)
  })

  it("hybrid_search tells the model to try again in a few minutes", async () => {
    expect(await run("hybrid_search", { query: "billing" })).toBe(
      "The knowledge of the Workspace is still building. Try again in a few minutes. Use the other tools now.",
    )
  })

  it.each([
    ["graph_lookup", { nodeId: "kn_1" }],
    ["graph_neighbors", { nodeId: "kn_1" }],
  ])("%s gives knowledge_not_ready", async (name, args) => {
    const text = await run(name, args)
    expect(text).toContain("knowledge_not_ready")
    expect(text).toContain("Try again in a few minutes")
  })

  it("with model settings that cannot serve the plane, the model gets that cause and no time to wait", async () => {
    vi.stubEnv("MODEL_PROVIDER", "bedrock")
    try {
      const text = await run("hybrid_search", { query: "billing" })
      expect(text).toContain("knowledge_plane.model_settings")
      expect(text).not.toContain("Try again in a few minutes")
    } finally {
      vi.stubEnv("MODEL_PROVIDER", "openrouter")
    }
  })
})
