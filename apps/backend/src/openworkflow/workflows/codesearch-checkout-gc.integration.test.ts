import { randomBytes } from "node:crypto"

import { eq, sql } from "drizzle-orm"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import { OpenWorkflow } from "openworkflow"
import { BackendPostgres } from "openworkflow/postgres"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { describeWithDatabase } from "../../../test/db.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { repositories } from "../../db/schema/repositories.js"
import { generateObjectId } from "../../lib/id.js"
import {
  codesearchCheckoutGc,
  deleteRunsWithRebuildList,
  startPublishedRebuilds,
} from "./codesearch-checkout-gc.js"

const CODESEARCH = "http://codesearch.checkout-gc.test"

describeWithDatabase("the runs of the checkout collection", () => {
  const orgId = generateObjectId("org")
  const repositoryId = generateObjectId("repo")
  const namespace = `checkout_gc_${repositoryId}`
  const rebuild = { orgId, repositoryId, sha: randomBytes(20).toString("hex") }
  // Codesearch has lost the published checkout of this repository.
  const codesearch = setupServer(
    http.post(`${CODESEARCH}/:repositoryId/checkouts/sweep`, ({ params }) =>
      params.repositoryId === repositoryId
        ? HttpResponse.json({
            deletedEntries: 0,
            deletedBytes: 0,
            publishedMissing: true,
          })
        : new HttpResponse(null, { status: 409 }),
    ),
    // The repositories of the other tests of this database stay as they are.
    http.post(
      `${CODESEARCH}/:repositoryId/checkouts/delete`,
      () => new HttpResponse(null, { status: 409 }),
    ),
  )
  let backend: BackendPostgres

  /** Runs `use` with a worker that has `fn` as the workflow. */
  async function withWorker<T>(
    fn: typeof codesearchCheckoutGc.fn,
    use: (client: OpenWorkflow) => Promise<T>,
  ): Promise<T> {
    const client = new OpenWorkflow({ backend })
    client.implementWorkflow(codesearchCheckoutGc.spec, fn)
    const worker = client.newWorker({ concurrency: 1 })
    await worker.start()
    try {
      return await use(client)
    } finally {
      await worker.stop()
    }
  }

  const indexRuns = async () =>
    (
      await getSystemDb().execute<{ id: string }>(sql`
        select id from openworkflow.workflow_runs
        where workflow_name = 'repository-index' and input->>'orgId' = ${orgId}
      `)
    ).rows

  /** Everything that the runs of this test store, one text for each run. */
  const storedRuns = async () =>
    new Map(
      (
        await getSystemDb().execute<{ id: string; stored: string }>(sql`
          select id, concat(to_jsonb(run), (
            select jsonb_agg(attempt) from openworkflow.step_attempts attempt
            where attempt.namespace_id = run.namespace_id
              and attempt.workflow_run_id = run.id
          )) as stored
          from openworkflow.workflow_runs run
          where namespace_id = ${namespace}
        `)
      ).rows.map(({ id, stored }) => [id, stored.replaceAll(namespace, "")]),
    )

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL
    if (!databaseUrl) throw new Error("DATABASE_URL is unset")
    vi.stubEnv("AUTH_SECRET", "ci-auth-secret-must-be-at-least-32-chars")
    vi.stubEnv("CODESEARCH_URL", CODESEARCH)
    codesearch.listen({ onUnhandledFrame: "error" })
    initDb(databaseUrl)
    await getSystemDb()
      .insert(organizations)
      .values({
        id: orgId,
        name: "Checkout collection runs",
        slug: `checkout-gc-runs-${orgId}`,
        createdAt: new Date(),
      })
    await withOrgDbContext(orgId, (db) =>
      db.insert(repositories).values({
        id: repositoryId,
        orgId,
        name: "example/gc-runs",
        gitUrl: `https://github.com/example/gc-${repositoryId}.git`,
        lastIngestedHash: rebuild.sha,
      }),
    )
    backend = await BackendPostgres.connect(databaseUrl, {
      runMigrations: false,
      namespaceId: namespace,
    })
  })

  afterAll(async () => {
    await backend.stop()
    codesearch.close()
    vi.unstubAllEnvs()
    await getSystemDb().execute(sql`
      delete from openworkflow.workflow_runs
      where namespace_id = ${namespace} or input->>'orgId' = ${orgId}
        or idempotency_key like 'codesearch-checkout-gc:2099-%'
    `)
    await withOrgDbContext(orgId, (db) =>
      db.delete(repositories).where(eq(repositories.id, repositoryId)),
    )
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
    await closeDb()
  })

  it("store only counts, and a deploy deletes a finished run with a list", async () => {
    const counts = expect.objectContaining({ rebuilds: 1 })

    // This version: one index run, and no id in the run or in its steps.
    const current = await withWorker(
      codesearchCheckoutGc.fn,
      async (client) => {
        const handle = await client.runWorkflow(codesearchCheckoutGc.spec, {
          hour: "2099-01-01T00",
        })
        expect(await handle.result({ timeoutMs: 20_000 })).toEqual(counts)
        return handle.workflowRun.id
      },
    )
    expect(await indexRuns()).toHaveLength(1)
    const stored = (await storedRuns()).get(current)
    expect(stored).toContain("collect-and-rebuild")
    expect(stored).not.toContain(orgId)
    expect(stored).not.toContain(repositoryId)

    // The earlier version: it stored the list and queued the index. The deploy
    // comes before its run ends.
    const earlier = await withWorker(
      async ({ input, step }) => {
        const result = await step.run({ name: "collect" }, () => ({
          rebuilds: [rebuild],
        }))
        await step.run({ name: "rebuild-published" }, () =>
          startPublishedRebuilds(result.rebuilds, input.hour),
        )
        await step.sleep("deploy", "5 seconds")
        throw new Error("The worker of this version goes on after the sleep")
      },
      async (client) => {
        const handle = await client.runWorkflow(codesearchCheckoutGc.spec, {
          hour: "2099-01-01T01",
        })
        await vi.waitFor(
          async () =>
            expect((await storedRuns()).get(handle.workflowRun.id)).toContain(
              '"deploy"',
            ),
          { timeout: 20_000, interval: 100 },
        )
        return handle.workflowRun.id
      },
    )
    const queued = await indexRuns()
    expect(queued).toHaveLength(2)

    // The deploy keeps an open run, and each run of another workflow.
    const other = `run_${generateObjectId("repo")}`
    await getSystemDb().execute(sql`
      insert into openworkflow.workflow_runs
        (namespace_id, id, workflow_name, status, config, attempts, output,
          created_at, updated_at)
      values (${namespace}, ${other}, 'another-workflow', 'completed', '{}', 1,
        ${JSON.stringify({ rebuilds: [rebuild] })}, now(), now())
    `)
    await deleteRunsWithRebuildList()
    expect([...(await storedRuns()).keys()].sort()).toEqual(
      [current, earlier, other].sort(),
    )

    // This version goes on with the run. Its index run ended and codesearch
    // still has no checkout, so the collection finds the revision again: the
    // key of the hour queues no second index run.
    await getSystemDb().execute(sql`
      update openworkflow.workflow_runs
      set status = 'completed', finished_at = now()
      where workflow_name = 'repository-index' and input->>'orgId' = ${orgId}
    `)
    await withWorker(codesearchCheckoutGc.fn, () =>
      vi.waitFor(
        async () =>
          expect(
            (await backend.getWorkflowRun({ workflowRunId: earlier }))?.output,
          ).toEqual(counts),
        { timeout: 20_000, interval: 100 },
      ),
    )
    expect(await indexRuns()).toEqual(queued)

    // It ended, and its old step still holds the list.
    expect((await storedRuns()).get(earlier)).toContain(repositoryId)
    await deleteRunsWithRebuildList()
    expect([...(await storedRuns()).keys()].sort()).toEqual(
      [current, other].sort(),
    )
  }, 75_000)
})
