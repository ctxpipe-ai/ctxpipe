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
import { generateObjectId } from "../../lib/id.js"
import { markRepositoryIndexingReadyWithIssues } from "../../models/repositories.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { indexingOutcome } from "../indexing-outcome.js"
import { repositoryIndex } from "./repository-index.js"

const SHA = "cccccccccccccccccccccccccccccccccccccccc"
const CODESEARCH = "http://codesearch.scip-gap.test"
// The issue of the scip:java phase when the Java build of the only root
// cannot download its plugins in the sandbox (CTX-1929).
const ISSUE =
  "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build cannot download its plugins or dependencies, because indexers run with no network."

// A SCIP phase that skips a Java build root gives an issue, and the phase
// succeeds. The repository then shows the gap: complete_with_issues, with the
// issue as its index error, not ready (CTX-1929, part 2).
describe("repository-index with a Java build that cannot build in the sandbox", () => {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
  const orgId = generateObjectId("org")
  const repositoryId = generateObjectId("repo")
  const namespace = `index_scip_gap_${suffix}`
  const server = setupServer(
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
    runner.implementWorkflow(repositoryIndex.spec, repositoryIndex.fn)
    worker = runner.newWorker({ concurrency: 1 })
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
    { timeout: 45_000 },
    async () => {
      if (!runner) throw new Error("OpenWorkflow runner missing")
      const handle = await runner.runWorkflow(repositoryIndex.spec, {
        orgId,
        repositoryId,
        targetHash: SHA,
      })
      const state = await handle.result({ timeoutMs: 15_000 })
      expect(state).toMatchObject({
        targetHash: SHA,
        searchIndexOk: true,
        scipIndexOk: false,
        scipIndexError: ISSUE,
      })

      // The mark-success step of repository-ingestion.
      const outcome = indexingOutcome(state)
      expect(outcome).toEqual({ kind: "ready-with-issues", error: ISSUE })
      await withOrgDbContext(orgId, () =>
        markRepositoryIndexingReadyWithIssues({
          repositoryId,
          targetHash: SHA,
          error: outcome.kind === "ready-with-issues" ? outcome.error : "",
        }),
      )
      const [row] = await withOrgDbContext(orgId, (db) =>
        db
          .select({
            indexReady: repositories.indexReady,
            indexingStatus: repositories.indexingStatus,
            indexingError: repositories.indexingError,
          })
          .from(repositories)
          .where(eq(repositories.id, repositoryId)),
      )
      expect(row).toEqual({
        indexReady: true,
        indexingStatus: "complete_with_issues",
        indexingError: ISSUE,
      })
    },
  )
})
