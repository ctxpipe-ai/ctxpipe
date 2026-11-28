import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import { beforeAll, expect, it } from "vitest"

import { withOrgIdContext } from "../auth/withAuth.js"
import { withOrgDbContext } from "../db/client.js"
import { workspaceKnowledgeChunks } from "../db/schema/workspaces.js"
import { hydrateKnowledgeTree } from "../domain/workspaces/hydrate.js"
import {
  type NativeHydrationFixture,
  withNativeHydrationFixture,
} from "../test/native-hydration-fixture.js"
import { commitHydrateProjection } from "./workspaces.js"

beforeAll(() => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required for the chunk copy test")
})

// 10,000 files with 10 sections each: about 100,000 chunks, the size of a
// large first hydrate (CTX-1727).
const FILES = 10_000
const SECTIONS = 10
/** The files whose chunks have an embedding before they move. */
const EMBEDDED = 100

/** The units of FILES files under `folder`. The text of a file does not name the folder, so each folder has the same chunk hashes. */
function units(f: NativeHydrationFixture, folder: string) {
  return hydrateKnowledgeTree({
    workspaceId: f.workspaceId,
    files: Array.from({ length: FILES }, (_, file) => ({
      path: `${folder}/doc-${file}.md`,
      content: `# Doc ${file}\n${Array.from(
        { length: SECTIONS },
        (_, section) =>
          `\n## Part ${section}\nText of part ${section} of doc ${file}.\n`,
      ).join("")}`,
    })),
  }).units
}

function commit(f: NativeHydrationFixture, list: ReturnType<typeof units>) {
  return commitHydrateProjection({
    orgId: f.org.id,
    revision: f.revision,
    displayName: null,
    formatVersion: null,
    legacyKnowledgeFiles: 0,
    units: list,
    skipped: [],
    embeddingModel: "fixture-embedding",
  })
}

async function timed<T>(run: () => Promise<T>) {
  const started = performance.now()
  const result = await run()
  return { result, seconds: (performance.now() - started) / 1000 }
}

it(
  "a first hydrate of 100,000 new chunks commits in seconds, and so does a move of all of them, in which a new chunk copies the embedding of the old chunk with its hash",
  { timeout: 600_000 },
  async () =>
    withNativeHydrationFixture({ count: 1 }, async (f) => {
      await withOrgIdContext(f.org, async () => {
        const first = await timed(() => commit(f, units(f, "a")))
        expect(first.result).toMatchObject({
          mode: "full",
          chunkRowsInserted: FILES * SECTIONS,
        })
        // The old copy took 60 s for 10,000 new chunks and about 2 hours for
        // 100,000: it grew with the square of the count. The inserts alone
        // take a few seconds; the bound leaves room for a loaded host.
        expect(first.seconds).toBeLessThan(120)

        // Embed the chunks of the first EMBEDDED files. A vector of 2,000
        // dimensions takes about 8 KB, so the test embeds only part.
        const vector = Array(2000).fill(0.02)
        await withOrgDbContext(f.org.id, async (db) => {
          const ids = (
            await db
              .selectDistinct({ unitId: workspaceKnowledgeChunks.unitId })
              .from(workspaceKnowledgeChunks)
              .where(eq(workspaceKnowledgeChunks.workspaceId, f.workspaceId))
          )
            .map((row) => row.unitId)
            .sort()
            .slice(0, EMBEDDED)
          await db
            .update(workspaceKnowledgeChunks)
            .set({ embedding: vector })
            .where(
              and(
                eq(workspaceKnowledgeChunks.workspaceId, f.workspaceId),
                inArray(workspaceKnowledgeChunks.unitId, ids),
              ),
            )
        })

        // Every file moves to a new folder: each chunk is new, and the chunks
        // of the embedded files copy the embedding of their old chunk.
        const moved = await timed(() => commit(f, units(f, "b")))
        expect(moved.result).toMatchObject({
          mode: "full",
          chunkRowsInserted: FILES * SECTIONS,
          chunkRowsDeleted: FILES * SECTIONS,
        })
        expect(moved.seconds).toBeLessThan(120)

        const chunks = workspaceKnowledgeChunks
        const [counts] = await withOrgDbContext(f.org.id, (db) =>
          db
            .select({
              all: sql<number>`count(*)::integer`,
              empty: sql<number>`count(*) filter (where ${isNull(chunks.embedding)})::integer`,
              copied: sql<number>`count(*) filter (where ${chunks.embedding} = ${JSON.stringify(vector)}::vector)::integer`,
            })
            .from(chunks)
            .where(eq(chunks.workspaceId, f.workspaceId)),
        )
        expect(counts).toEqual({
          all: FILES * SECTIONS,
          empty: (FILES - EMBEDDED) * SECTIONS,
          copied: EMBEDDED * SECTIONS,
        })
      })
    }),
)
