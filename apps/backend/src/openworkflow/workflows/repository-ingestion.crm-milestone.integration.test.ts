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
import { members, organizations, users } from "../../db/schema/auth.js"
import { crmIntakeOutbox } from "../../db/schema/crm_intake_outbox.js"
import { repositories } from "../../db/schema/repositories.js"
import { generateObjectId } from "../../lib/id.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { repositoryIndex } from "./repository-index.js"
import { repositoryIngestion } from "./repository-ingestion.js"

const SHA = "cccccccccccccccccccccccccccccccccccccccc"
const CODESEARCH = "http://codesearch.crm-milestone.test"

// The first ingestion done in an organization is the `workspace-ingested`
// milestone of its owner for the CRM (CTX-1991). Codesearch is msw;
// Postgres and OpenWorkflow are real.
describe("repository-ingestion records workspace-ingested for the CRM", () => {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`
  const orgId = generateObjectId("org")
  const repositoryId = generateObjectId("repo")
  const ownerId = `user_crm_ingest_${suffix}`
  const namespace = `ingest_crm_${suffix}`
  const server = setupServer(
    http.post(`${CODESEARCH}/:repositoryId/resolve-ref`, () =>
      HttpResponse.json({ branch: "main", hash: SHA }),
    ),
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
      HttpResponse.json({ ok: true }),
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
    // Only hosted production records milestones.
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production")
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "")
    vi.stubEnv("CRM_INTAKE_URL", "https://crm.example.test/intake/v1/contacts")
    server.listen({ onUnhandledFrame: "error" })
    initDb(databaseUrl)
    await getSystemDb()
      .insert(organizations)
      .values({
        id: orgId,
        name: "CRM milestone",
        slug: `crm-ingest-${suffix}`,
        createdAt: new Date(),
      })
    await getSystemDb()
      .insert(users)
      .values({
        id: ownerId,
        name: "Owner",
        email: `owner-${suffix}@crm-ingest.example.com`,
      })
    await getSystemDb()
      .insert(members)
      .values({
        id: `mbr_crm_ingest_${suffix}`,
        organizationId: orgId,
        userId: ownerId,
        role: "owner",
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
    // The outbox row goes with the user.
    await getSystemDb().delete(users).where(eq(users.id, ownerId))
    await closeDb()
  })

  it(
    "records the milestone of the owner when the repository is ready",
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
      const [repository] = await withOrgDbContext(orgId, (db) =>
        db
          .select({ indexingStatus: repositories.indexingStatus })
          .from(repositories)
          .where(eq(repositories.id, repositoryId)),
      )
      expect(repository?.indexingStatus).toBe("ready")
      const rows = await getSystemDb()
        .select()
        .from(crmIntakeOutbox)
        .where(eq(crmIntakeOutbox.userId, ownerId))
      expect(rows).toMatchObject([
        {
          source: "workspace-ingested",
          sentAt: null,
          payload: null,
          occurredAt: expect.any(Date),
        },
      ])
    },
  )
})
