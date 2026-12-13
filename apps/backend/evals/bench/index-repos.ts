import "../knowledge/eval-namespace.js"
import { parseArgs } from "node:util"

import { sql } from "drizzle-orm"
import { OpenWorkflow } from "openworkflow"

import { withOrgIdContext } from "../../src/auth/withAuth.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../src/db/client.js"
import {
  markRepositoryIndexingReady,
  markRepositoryIndexingReadyWithIssues,
} from "../../src/models/repositories.js"
import { initEvlog } from "../../src/observability/logger.js"
import { openWorkflowNamespaceId } from "../../src/openworkflow/namespace.js"
import { connectOpenWorkflowBackend } from "../../src/openworkflow/storable-backend.js"
import { repositoryIndex } from "../../src/openworkflow/workflows/repository-index.js"

/*
 * Index the linked repositories of a Workspace of the bench stack in
 * codesearch (`stack.sh`, CTX-1665), each at the commit that its git source
 * pins, so that search_code and find_symbol answer as in production. It runs
 * only the codesearch steps of an ingestion (the workflow `repository-index`:
 * clone, Zoekt, SCIP) and then publishes the revision, as the native index
 * proof does (`src/test/native-index-fixture.ts`). No model call. A
 * repository that serves its pin already is skipped, except with --rebuild
 * (each repository) or --reindex (a repository with an incomplete SCIP index).
 * Exit 0 when each repository serves its pin, else 1.
 *
 *   bun --no-env-file evals/bench/index-repos.ts --org SLUG --workspace SLUG [--rebuild | --reindex]
 */

const { values } = parseArgs({
  options: {
    org: { type: "string" },
    workspace: { type: "string" },
    // Index each repository again, also one that serves its pin: codesearch
    // has a new volume, and its index files are gone.
    rebuild: { type: "boolean" },
    // Index again each repository with an incomplete SCIP index
    // (complete_with_issues), at its pin.
    reindex: { type: "boolean" },
  },
})
const databaseUrl = process.env.DATABASE_URL
if (!values.org || !values.workspace || !databaseUrl) {
  process.stderr.write(
    "Usage: DATABASE_URL=… CODESEARCH_URL=… AUTH_SECRET=… index-repos.ts --org SLUG --workspace SLUG [--rebuild | --reindex]\n",
  )
  process.exit(2)
}
// The ids of hydrate-twin.ts.
const org = {
  id: `org_${values.org.replaceAll("-", "_")}`,
  slug: values.org,
}
const workspaceId = `${org.id.replace(/^org_/, "ws_")}_${values.workspace}`

// One progress line for each repository, for the log of stack.sh.
const report = (line: string) => process.stdout.write(`${line}\n`)

// A bench org has no GitHub connection. For a private repository of a user
// org, the clone request gets the token of the user (org.py), as it gets the
// token of a connection in production.
const token = process.env.ORGBENCH_GITHUB_TOKEN
if (token) {
  const send = globalThis.fetch
  const withToken: typeof send = Object.assign(
    (...[url, init]: Parameters<typeof send>) =>
      init?.method === "POST" && String(url).endsWith("/index/clone-checkout")
        ? send(url, {
            ...init,
            body: JSON.stringify({
              ...JSON.parse(String(init.body)),
              plainGit: undefined,
              githubToken: token,
            }),
          })
        : send(url, init),
    send,
  )
  globalThis.fetch = withToken
}

initEvlog()
initDb(databaseUrl)
const namespace = openWorkflowNamespaceId()
const backend = await connectOpenWorkflowBackend(databaseUrl)
const runner = new OpenWorkflow({ backend })
runner.implementWorkflow(repositoryIndex.spec, repositoryIndex.fn)
const worker = runner.newWorker({ concurrency: 1 })
await worker.start()
let failed = 0
try {
  // Each git source of the Workspace pins one repository at one commit.
  const pins = await withOrgDbContext(org.id, async (db) => {
    const result = await db.execute(sql`
      select r.id, r.git_url as "gitUrl", s.scope->>'commit' as sha,
        r.last_ingested_hash = s.scope->>'commit' as published,
        r.indexing_status = 'complete_with_issues' as "scipGap"
      from workspace_sources s
      join repositories r on r.org_id = s.org_id and r.git_url = s.scope->>'url'
      where s.workspace_id = ${workspaceId} and s.provider = 'git' and s.status = 'ok'
      order by r.git_url`)
    return result.rows as {
      id: string
      gitUrl: string
      sha: string
      published: boolean | null
      scipGap: boolean | null
    }[]
  })
  if (pins.length === 0)
    throw new Error(`The Workspace ${workspaceId} has no git source.`)
  for (const pin of pins) {
    if (pin.published && !(values.reindex && pin.scipGap) && !values.rebuild) {
      report(`${pin.gitUrl}@${pin.sha}: serves its pin`)
      continue
    }
    // The hydrate removes the code index that it queues (hydrate.ts), and
    // that leaves the ingestion request of the repository with no run. The
    // publish below writes only a repository with no request.
    await withOrgDbContext(org.id, (db) =>
      db.execute(sql`
        delete from repository_ingestion_requests request
        where request.repository_id = ${pin.id} and not exists (
          select 1 from openworkflow.workflow_runs run where run.id = request.workflow_run_id)`),
    )
    const started = performance.now()
    const handle = await runner.runWorkflow(repositoryIndex.spec, {
      repositoryId: pin.id,
      orgId: org.id,
      targetHash: pin.sha,
      ingestionV2: true,
      // A published revision is indexed again only as a rebuild.
      ...(values.rebuild || pin.published ? { rebuild: true as const } : {}),
    })
    try {
      const result = await handle.result({ timeoutMs: 3 * 60 * 60 * 1000 })
      const seconds = Math.round((performance.now() - started) / 1000)
      // With no Zoekt index, search_code cannot answer for the repository:
      // it stays unpublished, so status fails and the next up indexes it
      // again. A SCIP gap publishes with its issue, as in production
      // (complete_with_issues), and status reports it.
      if (!result.searchIndexOk) {
        failed += 1
        report(
          `${pin.gitUrl}@${pin.sha}: no Zoekt index after ${seconds} s (${result.searchIndexError}); not published`,
        )
        continue
      }
      await withOrgIdContext(org, () =>
        result.scipIndexError
          ? markRepositoryIndexingReadyWithIssues({
              repositoryId: pin.id,
              targetHash: pin.sha,
              error: result.scipIndexError,
            })
          : markRepositoryIndexingReady({
              repositoryId: pin.id,
              targetHash: pin.sha,
            }),
      )
      const published = await withOrgDbContext(
        org.id,
        async (db) =>
          (
            await db.execute(
              sql`select 1 from repositories where id = ${pin.id} and last_ingested_hash = ${pin.sha}`,
            )
          ).rows.length === 1,
      )
      if (!published) failed += 1
      report(
        `${pin.gitUrl}@${pin.sha}: indexed in ${seconds} s; SCIP ${result.scipIndexOk ? "ok" : `incomplete (${result.scipIndexError})`}${published ? "" : "; not published"}`,
      )
    } catch (error) {
      failed += 1
      report(
        `${pin.gitUrl}@${pin.sha}: the index failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
} finally {
  await worker.stop()
  await getSystemDb().execute(
    sql`delete from openworkflow.workflow_runs
      where namespace_id = ${namespace} and input->>'orgId' = ${org.id}
        and status not in ('completed', 'failed')`,
  )
  await backend.stop()
  await closeDb()
}
process.exit(failed ? 1 : 0)
