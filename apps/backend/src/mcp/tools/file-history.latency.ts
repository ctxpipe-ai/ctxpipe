import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { servingIdForKnowledgePath } from "../../domain/workspaces/hydrate.js"
import { createKnowledgeStore } from "../../knowledge-store/knowledge-store.js"
import { startClickHouse } from "../../test/clickhouse.js"
import {
  servePlaneHead,
  writePlaneDocuments,
} from "../../test/knowledge-plane.js"
import { seedServedWorkspace } from "../../test/knowledge-search-fixture.js"
import { callTool, connectToolClient } from "../../test/mcp-tool-client.js"
import { insertLinkedRepositoryRows } from "../../test/workspace-links-fixture.js"
import { fileHistoryTool } from "./file-history.js"

let seed: SeededOrg
let client: Client
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>

beforeAll(async () => {
  clickHouse = await startClickHouse()
  const url = await clickHouse.freshDatabase()
  vi.stubEnv("CLICKHOUSE_URL", url)
  seed = await seedOrg()
  const sha = "a".repeat(40)
  const { workspaceId } = await seedServedWorkspace({
    seed,
    slug: "large",
    sha,
  })
  await withOrgDbContext(seed.orgId, (db) =>
    insertLinkedRepositoryRows(db, {
      orgId: seed.orgId,
      workspaceId,
      gitUrl: "https://github.com/acme/shop",
    }),
  )
  const store = createKnowledgeStore(url)
  const start = Date.UTC(2020, 0, 1)
  const pull = (number: number) => {
    const path = `github/pulls/acme/shop/${number}--${number}.md`
    const time = new Date(start + number * 3_600_000)
    // Each pull request changes the lockfile and 9 of 5,000 source files, so
    // a source file has about 18 pull requests.
    const files = [
      "pnpm-lock.yaml",
      ...Array.from({ length: 9 }, (_, index) => {
        const file = (number * 9 + index * 557) % 5_000
        return `packages/p${file % 50}/src/file-${file}.ts`
      }),
    ]
    return {
      document: {
        docKey: servingIdForKnowledgePath(workspaceId, path),
        kind: "PullRequest",
        title: `Change ${number}`,
        path,
        sourceType: "merged-pr",
        source: "",
        summary: "",
        mime: "",
        observedAt: time,
      },
      chunks: [0, 1, 2, 3].map((ordinal) => ({
        ordinal,
        text: `Change ${number}\n\nPart ${ordinal}. ${"It changes the limit of a request. ".repeat(20)}`,
        startLine: 1,
        endLine: 2,
        embedding: [1, 0, 0],
      })),
      // A link to the pull request before it.
      relations: [
        {
          srcChunk: 0,
          predicate: "LINKS_TO",
          dstDoc: servingIdForKnowledgePath(
            workspaceId,
            `github/pulls/acme/shop/${number - 1}--${number - 1}.md`,
          ),
          confidence: 1,
          validFrom: null,
          validTo: null,
          source: "git",
          altText: "",
          observedAt: time,
        },
      ],
      fileChanges: files.map((file) => ({
        repository: "https://github.com/acme/shop",
        path: file,
        status: "modified",
        previousPath: "",
        state: "merged" as const,
        openedAt: time,
        changedAt: time,
      })),
    }
  }
  try {
    for (let first = 0; first < 10_000; first += 1_000)
      await writePlaneDocuments(
        store,
        { orgId: seed.orgId, workspaceId },
        Array.from({ length: 1_000 }, (_, index) => pull(first + index)),
      )
  } finally {
    await store.close()
  }
  await servePlaneHead({ orgId: seed.orgId, workspaceId, tip: sha })
  client = await connectToolClient(seed, fileHistoryTool)
}, 240_000)

afterAll(async () => {
  await client?.close()
  if (seed) {
    await withOrgDbContext(seed.orgId, async (db) => {
      await db
        .delete(workspaceSources)
        .where(eq(workspaceSources.orgId, seed.orgId))
      await db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId))
    })
    await cleanupSeededOrg(seed)
  }
  await clickHouse?.stop()
  vi.unstubAllEnvs()
})

it.each([
  [
    "a source file",
    (run: number) => `packages/p${run % 50}/src/file-${run}.ts`,
  ],
  ["the file that each pull request changed", () => "pnpm-lock.yaml"],
  ["a folder", (run: number) => `packages/p${run % 50}`],
])(
  "answers for %s of a Workspace with 10,000 pull requests with a p95 under 300 ms",
  { timeout: 120_000 },
  async (name, pathOf) => {
    const times: number[] = []
    for (let run = 0; run < 65; run += 1) {
      const started = performance.now()
      const result = await callTool(client, "file_history", {
        org: seed.orgSlug,
        path: pathOf(run),
      })
      // The first five calls open the connections.
      if (run >= 5) times.push(performance.now() - started)
      expect(result.isError).toBeFalsy()
      const { pullRequests } = result.structuredContent as {
        pullRequests: unknown[]
      }
      expect(pullRequests.length).toBeGreaterThan(0)
    }
    times.sort((a, b) => a - b)
    const at = (share: number) =>
      Math.round(times[Math.ceil(times.length * share) - 1] ?? 0)
    process.stdout.write(
      `file_history, ${name}: p50 ${at(0.5)} ms, p95 ${at(0.95)} ms\n`,
    )
    expect(at(0.95)).toBeLessThan(300)
  },
)
