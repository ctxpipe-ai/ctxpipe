# Database rules

Rules for Postgres: transactions, row-level security, query plans, migrations and purges.

## IDs are TEXT <prefix>_<base32 uuidv7> made in lib/id.ts, not serial or random ids
- **Rule:** IDs are TEXT `<prefix>_<base32(uuidv7 bytes)>` (for example `repo_...`), made in `apps/backend/src/lib/id.ts` (uuid v7 and `@scure/base` base32nopad). Better Auth `advanced.database.generateId` delegates there after it maps the model to a type slug. `repositoryIdSchema` accepts the legacy `repo_[A-Z2-7]+` and the newer `repo_[0-9a-v]+` forms.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

## Org SQL is a short transaction; no SQL across I/O
- **Rule:** Call `initDb` once at startup and get the database through the AsyncLocalStorage helpers; do not pass it through request context. Tenant SQL goes through `withOrgDbContext` / `orgSql` / `getOrgDb()`: a short `BEGIN` + `SET LOCAL app.organization_id` + `COMMIT` on the transaction-mode pooler, which is the RLS hook. A nested same-org call reuses the open transaction; a nested call for another org, or with its own idle timeout, throws; an inner throw aborts the outer transaction (no savepoints) ([ADR-041](../../../.ai/memory/decisions/ADR-041-short-org-sql-unique-sandbox-rows.md), [ADR-042](../../../.ai/memory/decisions/ADR-042-postgres-rls-app-role.md)). `withSystemDbContext` / `getSystemDb()` is only for Better Auth tables, `organizations`, `members`, `invitations` and `connection_directory`. Never query tenant rows without an org filter in SQL (no post-filtering at runtime); routes use only the validated `c.get("orgId")`, with no header fallback. Prefer the Drizzle query API. Request middleware (`withNetworkOrgContext`) puts only the org id in AsyncLocalStorage; it opens no transaction. No SQL connection or transaction spans GitHub, sandbox provider, codesearch, FalkorDB, connector HTTP, model or embedding calls, or `enqueueWorkspace*`; those gateways call `assertNotInOrgDbContext()`. Two incidents show why: a polled connector status endpoint that called GitHub inside the request transaction left idle transactions, the pool timed out, and auth, MCP and connectors queued for 30–120 s; and `ctx_advisor` held a transaction across a 48–60 s model run until Postgres killed it (`Connection terminated unexpectedly`). Treat that error as a transaction-scope bug and do not swallow it. Status reads use stored or bounded-cache state, provider calls have short timeouts, and stable screens do not poll every few seconds. Do not `SET SESSION` on the pooled URL, hold a `PoolClient` until the response, add `connect()` retries, use session advisory locks or add a second lock pool; sandbox ownership is an expiring owner-token row.
- **Category:** convention
- **Date:** 2026-08-31
- **Source:** migrated from patterns.md (DB access, Query, Repository SQL safety); user correction (RLS is a hard requirement; lock pool caused DELETE 500; ADR-042 enablement); production Railway incident diagnosis (GitHub quota exhaustion, idle transaction termination, pg-pool acquisition timeouts); PR-304 preview black-box `ctx_advisor` tools/call on a newly created empty org

## Ingestion Postgres pool hygiene
- **Rule:** do not wrap a whole ingestion phase in one `withOrgDbContext`. Use short transactions per chunk or per phase. Code that can already be in an org context reuses `tryGetOrgDb()`: a parallel fan-out otherwise takes one pool connection for each branch. Treat Node `AggregateError` with nested `ETIMEDOUT` and pg `timeout exceeded when trying to connect` as transient in `isTransientDbConnectionError` (walk `AggregateError.errors`, not only `.cause`).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## `purgeRepositoryEvidencePg` must be set-based
- **Rule:** after chunked evidence delete, prefetch remaining evidence once, bulk-`DELETE` fully-owned claims + set-based orphan objects (`NOT EXISTS` claim refs). Only multi-source residuals get confidence updates. Do not per-claim `reconcileClaimAfterEvidenceChange` for repo purge (N+1; ~1s/claim on Neon). Partial-ingest path may still use per-claim reconcile.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Do not squash migrations that a preview database already ran
- **Rule:** The database of a preview stays between the deploys of its PR. Deleting applied Drizzle folders and regenerating the same DDL under a new tag re-runs `CREATE UNIQUE INDEX` and fails with `42P07`. Keep the original folders, or make the replacement DDL idempotent (`IF NOT EXISTS`) like `clean_lyja` / `smart_nextwave`. Never squash unreleased history that a long-lived PR branch may already have applied. To fix a wrong data step in a migration that never reached `main`, you may edit that migration in place, because production never ran it. A preview database that already ran it keeps its old result; treat that as test data, not as a reason for a second migration.
- **Category:** convention
- **Date:** 2026-08-19 (in-place edit rule added 2026-10-12)
- **Source:** slack-connector PR deploy (`connections_slack_team_id_uq` already exists); team lead decision on the PR 280 Workspace-link migration fix

## Product row backfills are SQL, not OpenWorkflow enqueue
- **Rule:** Fill existing product rows with SQL in a custom migration (the `drizzle-migrations` skill, "Data backfills"). Do not copy `t08_enqueue_scip_migration_workflows` (`INSERT INTO openworkflow.workflow_runs`) for product data backfills. That migration existed to reindex every repo. Dest Workspace create/link is `INSERT` into `workspaces` / `workspace_linked_repositories` only — no job start from `db:migrate`.
- **Category:** convention
- **Date:** 2026-08-20
- **Source:** user correction (git-backed workspaces dest backfill); amended 2026-12-01 (CTX-1853, team lead: points to the data-backfill steps of the drizzle-migrations skill)

## Database URLs on Aurora: no `sslrootcert`, trust through the image
- **Rule:** In the hosted stack on Aurora (the Pulumi project `machines/hosted` of the factory repo) and in the cutover tools, give migrate, the backend and the worker a database URL with `?sslmode=verify-full` and no `sslrootcert`. The OpenWorkflow driver (the `postgres` package) sends each URL parameter that it does not know to the server, and Aurora refuses `sslrootcert`. The process trusts the RDS CA through `NODE_EXTRA_CA_CERTS`, which the backend and worker images set to the absolute path `/app/apps/backend/certs/rds-global-bundle.pem`. Only libpq tools (`pg_dump`, `pg_restore`, as in `copyDatabase`) need `sslrootcert`, set to that path. The self-host construct `@ctxpipe/aws-cdk` builds its own URLs and does not follow this rule.
- **Category:** infrastructure
- **Date:** 2026-11-11
- **Source:** the sandbox rehearsals 1 and 2 of the cutover (CTX-1217) on Aurora PostgreSQL 17

## Query plans under row-level security: check them as `ctxpipe_app`
- **Rule:** Under row-level security, Postgres does not use an index for an operator that is not leakproof, such as `tsvector @@ tsquery` (GIN) or the jsonb and array operators. On a table whose policy applies to the role, the condition becomes a filter on every row of the org. This holds even when the query only joins such a table. The owner and a superuser skip the policy, so their plans hide the problem. Check a query plan as `ctxpipe_app` (`SET LOCAL ROLE ctxpipe_app`), never as the owner or a superuser, and give a plan test the same role. When a non-leakproof condition must use its index, read the table through a view with the policy's own condition (`orgCondition` in `apps/backend/src/db/schema/org-rls.ts`) and `WITH CASCADED CHECK OPTION` ([ADR-042](../../../.ai/memory/decisions/ADR-042-postgres-rls-app-role.md), revision 2026-11-18). The view reads the table as its owner, to whom the policy does not apply. Put the indexed match in a `MATERIALIZED` CTE that reads only the view, and join the tables that have policies after it. Statistics are per table, not per org, so a term that is common in other orgs makes a btree index on the org look cheaper, and the match is again row by row. Give the CTE no condition that a btree index can serve: index the org and the Workspace with the match (btree_gin, each as `<column> COLLATE "C"`, which no btree index holds). Scan the index once for each Workspace, with its id a constant: the planner may leave a joined id to a filter, and then the scan reads the matches of the whole org. On Aurora, only a superuser can mark a function leakproof, so that is not a fix.
- **Category:** database
- **Date:** 2026-11-18
- **Source:** CTX-1380: the knowledge search read every chunk of its scope as `ctxpipe_app` and took 59.7 s in production; then the plan test failed in CI when other orgs held the terms; team lead request

## Vector search plans: force the HNSW index for a large scope, and measure cold
- **Rule:** Postgres does not count the reads of a TOASTed value in the cost of a plan. A `vector(2000)` is about 8 KB, and Postgres stores it out of line. So for a large filtered scope, the planner prefers an exact scan. That scan reads every vector of the scope, from storage when the cache is cold. With 12,000 chunks in scope, it read about 15 times more than the HNSW walk. Above the crossover, run the HNSW candidates as their own statement. Before it, set `enable_seqscan`, `enable_sort` and `enable_incremental_sort` off for the transaction (`set_config(..., true)`). After it, set them on again, so that only that statement is forced. The crossover depends on the share of the scope in the index, because a filtered walk reads the vectors of other orgs: measure it. Measure plans cold, as `ctxpipe_app`. Evict the buffers first (`pg_buffercache_evict`, Postgres 17): a warm plan hides the reads.
- **Rule:** Build a large index with `CREATE INDEX CONCURRENTLY`, so that no write waits for the build. Drizzle runs every pending migration in one transaction, and a concurrent build cannot run in a transaction. So the migration is a no-op `SELECT 1` with a comment that says why, and drizzle-kit's snapshot holds the index. Add a step to `runMigrations` that builds the index after the migrations, on a connection of its own, and drops an index that it replaces with `DROP INDEX CONCURRENTLY`. Make the step idempotent, so that it builds an invalid index again.
- **Category:** database
- **Date:** 2026-11-19
- **Source:** CTX-1380: a cold knowledge search took 43 s in production after the full-text fix; team lead request

## The shared `ctxpipe_app` role on the host Postgres
- **Rule:** Do not change the password or the attributes of `ctxpipe_app` on the shared host Postgres (port 5433). The role belongs to the whole server, not to one database, and each worktree and each agent logs in with `ctxpipe_app:ctxpipe`. When migrate runs with a new `DATABASE_APP_PASSWORD`, it changes that password. Do not run it against this server. A rehearsal or a test that needs its own app role uses its own containers, its own role, or its own server.
- **Category:** testing
- **Date:** 2026-11-11
- **Source:** team lead correction, after a cutover rehearsal (CTX-1217) reset the password and stopped the checks of other agents for one minute
