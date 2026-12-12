import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import "../../../test/db.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { repositories } from "../../db/schema/repositories.js"
import { listLiveShas } from "../../domain/codesearchCheckoutGc.js"
import { generateObjectId } from "../../lib/id.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { repositoryIndex } from "./repository-index.js"
import { repositoryIngestion } from "./repository-ingestion.js"

const SHA = "cccccccccccccccccccccccccccccccccccccccc"
const CODESEARCH = "http://codesearch.scip-gap.test"
// The issue of the scip:java phase when the Java build of the only root
// cannot download its plugins in the sandbox (CTX-1929).
const ISSUE =
  "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build cannot download its plugins or dependencies, because indexers run with no network."

// A SCIP phase that skips a Java build root gives an issue, and the phase
// succeeds. The repository-ingestion workflow then publishes the gap: the
// row is complete_with_issues, with the issue as its index error, not ready
// (CTX-1929, part 2). Codesearch is msw; Postgres and OpenWorkflow are real.
describe("repository-ingestion with a Java build that cannot build in the sandbox", () => {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
  const orgId = generateObjectId("org")
  const repositoryId = generateObjectId("repo")
  const namespace = `ingest_scip_gap_${suffix}`
  // The live SHAs at each resolve-ref call. The last call of a run is the
  // tip check, after the index.
  const liveAtResolveRef: string[][] = []
  const server = setupServer(
    http.post(`${CODESEARCH}/:repositoryId/resolve-ref`, async () => {
      liveAtResolveRef.push(await listLiveShas())
      return HttpResponse.json({ branch: "main", hash: SHA })
    }),
    http.post(`${CODESEARCH}/:repositoryId/index/clone-checkout`, () =>
      HttpResponse.json({
        ok: true,
        targetHash: SHA,
        ingestMode: "full",
        changedPaths: [],
        deletedPaths: [],
        renames: [],
      }),
    ),
    http.post(`${CODESEARCH}/:repositoryId/index/zoekt`, () =>
      HttpResponse.json({ ok: true }),
    ),
    http.post(`${CODESEARCH}/:repositoryId/index/detect-languages`, () =>
      HttpResponse.json({
        ok: true,
        detectedLanguages: ["java"],
        languagesToIndex: ["java"],
      }),
    ),
    http.post(`${CODESEARCH}/:repositoryId/index/scip/java`, () =>
      HttpResponse.json({ ok: true, issue: ISSUE }),
    ),
    http.post(`${CODESEARCH}/:repositoryId/index/merge-scip`, () =>
      HttpResponse.json({ ok: true, shardCount: 1 }),
    ),
    http.post(`${CODESEARCH}/:repositoryId/checkouts/delete`, () =>
      HttpResponse.json({ deleted: [], skipped: [] }),
    ),
  )
  let backend: BackendPostgres | undefined
  let worker: ReturnType<OpenWorkflow["newWorker"]> | undefined
  let runner: OpenWorkflow | undefined

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL
    if (!databaseUrl)
      throw new Error("DATABASE_URL is required (pnpm dev:infra)")
    // The repository has no GitHub token, so the backend checks it as a
    // plain git URL (CTX-815). The test has its own DNS answer.
    usePlainGitNetwork({ lookup: async () => [{ address: "140.82.112.3" }] })
    vi.stubEnv("CODESEARCH_URL", CODESEARCH)
    vi.stubEnv("OPENWORKFLOW_NAMESPACE_ID", namespace)
    server.listen({ onUnhandledFrame: "error" })
    initDb(databaseUrl)
    await getSystemDb()
      .insert(organizations)
      .values({
        id: orgId,
        name: "SCIP gap",
        slug: `scip-gap-${suffix}`,
        createdAt: new Date(),
      })
    await withOrgDbContext(orgId, (db) =>
      db.insert(repositories).values({
        id: repositoryId,
        orgId,
        name: "java-app",
        gitUrl: "https://github.com/fixture/java-app.git",
      }),
    )
    backend = await BackendPostgres.connect(databaseUrl, {
      runMigrations: false,
      namespaceId: namespace,
    })
    runner = new OpenWorkflow({ backend })
    runner.implementWorkflow(repositoryIngestion.spec, repositoryIngestion.fn)
    runner.implementWorkflow(repositoryIndex.spec, repositoryIndex.fn)
    worker = runner.newWorker({ concurrency: 2 })
    await worker.start()
  })

  afterAll(async () => {
    await worker?.stop()
    await backend?.stop()
    server.close()
    vi.unstubAllEnvs()
    if (!process.env.DATABASE_URL) return
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where namespace_id = ${namespace} or input->>'orgId' = ${orgId}`,
    )
    await withOrgDbContext(orgId, (db) =>
      db.delete(repositories).where(eq(repositories.id, repositoryId)),
    )
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
    await closeDb()
  })

  it(
    "publishes the index as complete_with_issues, with the cause of the gap",
    { timeout: 60_000 },
    async () => {
      if (!runner) throw new Error("OpenWorkflow runner missing")
      const handle = await runner.runWorkflow(repositoryIngestion.spec, {
        orgId,
        repositoryId,
      })
      expect(await handle.result({ timeoutMs: 45_000 })).toMatchObject({
        repositoryId,
        targetHash: SHA,
      })
      const [row] = await withOrgDbContext(orgId, (db) =>
        db
          .select({
            indexReady: repositories.indexReady,
            indexingStatus: repositories.indexingStatus,
            indexingError: repositories.indexingError,
            lastIngestedHash: repositories.lastIngestedHash,
          })
          .from(repositories)
          .where(eq(repositories.id, repositoryId)),
      )
      expect(row).toEqual({
        indexReady: true,
        indexingStatus: "complete_with_issues",
        indexingError: ISSUE,
        lastIngestedHash: SHA,
      })
    },
  )

  // The checkout collection reads the output of the resolve-ref step by name
  // (`listLiveShas`). At the tip check, the index child has ended, so only
  // that output holds the SHA of the unfinished run.
  it(
    "keeps the SHA of the run live after its index child ends",
    { timeout: 60_000 },
    async () => {
      if (!runner) throw new Error("OpenWorkflow runner missing")
      const handle = await runner.runWorkflow(repositoryIngestion.spec, {
        orgId,
        repositoryId,
      })
      await handle.result({ timeoutMs: 45_000 })
      expect(liveAtResolveRef.at(-1)).toEqual([SHA])
    },
  )
})
