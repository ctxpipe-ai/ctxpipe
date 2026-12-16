import { randomUUID } from "node:crypto"

import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { closeDb, getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { organizationModelCosts } from "../db/schema/organization-model-costs.js"
import {
  applyAttribution,
  contextWithAttributionBag,
} from "../observability/attribution.js"
import { withLlmGeneration } from "../observability/llm-spans.js"
import {
  ModelCostSpanProcessor,
  modelCosts,
} from "../observability/model-cost-spans.js"
import { AttributionUrlSpanProcessor } from "../observability/otel.js"
import { writeModelCosts } from "./model-cost-writer.js"

const databaseUrl = process.env.DATABASE_URL ?? ""
const orgA = `org_${randomUUID()}`
const orgB = `org_${randomUUID()}`
const provider = new NodeTracerProvider({
  spanProcessors: [
    new AttributionUrlSpanProcessor(),
    new ModelCostSpanProcessor(),
  ],
})

/** One ended span with these attributes, as the model call code writes it. */
function span(
  name: string,
  startTime: string,
  attributes: Record<string, string | number | boolean>,
) {
  trace
    .getTracer("test")
    .startSpan(name, { startTime: new Date(startTime), attributes })
    .end()
}

async function rows(orgId: string) {
  const found = await withOrgDbContext(orgId, (db) =>
    db
      .select()
      .from(organizationModelCosts)
      .orderBy(organizationModelCosts.hour, organizationModelCosts.stage),
  )
  return found.map((row) => [
    row.hour.toISOString(),
    row.stage,
    Number(row.costUsd.toFixed(6)),
  ])
}

async function addOrganization(id: string) {
  await getSystemDb()
    .insert(organizations)
    .values({ id, name: "Model costs", slug: id, createdAt: new Date() })
}

describe("writeModelCosts", () => {
  beforeAll(async () => {
    if (!databaseUrl) throw new Error("DATABASE_URL is required")
    provider.register()
    initDb(databaseUrl)
    await addOrganization(orgA)
    await addOrganization(orgB)
  })

  afterAll(async () => {
    initDb(databaseUrl)
    await getSystemDb()
      .delete(organizations)
      .where(inArray(organizations.id, [orgA, orgB]))
    await closeDb()
    await provider.shutdown()
    trace.disable()
  })

  it("adds the cost of each model call to its organization, hour and stage", async () => {
    const a = { "ctxpipe.org.id": orgA }
    const call = (usd: number) => ({ ...a, "gen_ai.usage.cost": usd })
    span("ingestion.model_call", "2026-12-01T10:05:00Z", call(0.1))
    span("ingestion.model_call", "2026-12-01T10:59:59Z", call(0.2))
    span("ingestion.model_call", "2026-12-01T11:00:00Z", call(0.4))
    span("embeddings.embedTexts", "2026-12-01T10:05:00Z", call(0.01))
    span("generation #0", "2026-12-01T10:05:00Z", call(0.02))
    span("generation #12", "2026-12-01T10:05:00Z", call(0.03))
    span("jev.decide", "2026-12-01T10:05:00Z", call(0.001))
    span("knowledge.projection.apply", "2026-12-01T10:05:00Z", {
      ...a,
      "ctxpipe.knowledge.vision_cost_usd": 0.5,
    })
    // These do not count: a summary of calls that count, no organization,
    // and no cost.
    span("chat", "2026-12-01T10:05:00Z", {
      ...call(0.05),
      "ctxpipe.gen_ai.summary": true,
    })
    span("jev.decide", "2026-12-01T10:05:00Z", { "gen_ai.usage.cost": 9 })
    span("jev.decide", "2026-12-01T10:05:00Z", call(0))
    span("ingestion.model_call", "2026-12-01T10:05:00Z", {
      "ctxpipe.org.id": orgB,
      "gen_ai.usage.cost": 3,
    })
    await writeModelCosts()
    span("jev.decide", "2026-12-01T10:30:00Z", call(0.002))
    // A stop during a write waits for that write, and adds nothing again.
    void writeModelCosts()
    await writeModelCosts()

    expect(await rows(orgA)).toEqual([
      ["2026-12-01T10:00:00.000Z", "chat", 0.05],
      ["2026-12-01T10:00:00.000Z", "embeddings", 0.01],
      ["2026-12-01T10:00:00.000Z", "ingestion", 0.3],
      ["2026-12-01T10:00:00.000Z", "jev.decide", 0.003],
      ["2026-12-01T10:00:00.000Z", "vision", 0.5],
      ["2026-12-01T11:00:00.000Z", "ingestion", 0.4],
    ])
    expect(await rows(orgB)).toEqual([
      ["2026-12-01T10:00:00.000Z", "ingestion", 3],
    ])
  })

  it("does not fail a model call when the database is away, and writes its cost later", async () => {
    const before = (await rows(orgB)).length
    await closeDb()
    const { context: bagContext } = contextWithAttributionBag(ROOT_CONTEXT)
    const answer = await context.with(bagContext, () => {
      applyAttribution({ "ctxpipe.org.id": orgB })
      return withLlmGeneration(
        {
          name: "workspace.commit-subject",
          operation: "chat",
          usageFromResult: () => ({ cost: 0.25 }),
        },
        async () => "a subject",
      )
    })
    expect(answer).toBe("a subject")
    await writeModelCosts()

    initDb(databaseUrl)
    await writeModelCosts()
    const after = await rows(orgB)
    expect(after).toHaveLength(before + 1)
    expect(after.at(-1)?.slice(1)).toEqual(["workspace.commit-subject", 0.25])
  })

  it("counts a cost one time when a committed write runs again", async () => {
    span("jev.decide", "2026-12-03T00:00:00Z", {
      "ctxpipe.org.id": orgB,
      "gen_ai.usage.cost": 0.5,
    })
    await writeModelCosts()
    // The reply of the commit was lost: the process does not know the write.
    for (const total of modelCosts.values()) total.writtenUsd = 0
    await writeModelCosts()
    expect(await rows(orgB)).toContainEqual([
      "2026-12-03T00:00:00.000Z",
      "jev.decide",
      0.5,
    ])
  })

  it("drops the cost of a deleted organization and writes the others", async () => {
    const gone = `org_${randomUUID()}`
    for (const orgId of [gone, orgA])
      span("jev.decide", "2026-12-02T00:00:00Z", {
        "ctxpipe.org.id": orgId,
        "gen_ai.usage.cost": 0.7,
      })
    await writeModelCosts()
    expect((await rows(orgA)).at(-1)).toEqual([
      "2026-12-02T00:00:00.000Z",
      "jev.decide",
      0.7,
    ])
    // Its cost is gone: the organization now exists, and no row comes.
    await addOrganization(gone)
    await writeModelCosts()
    expect(await rows(gone)).toEqual([])
    await getSystemDb()
      .delete(organizations)
      .where(inArray(organizations.id, [gone]))
  })
})
