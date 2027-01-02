# ADR-042: Postgres RLS with a non-owner app role

**Status:** Accepted (revised 2026-10-17, 2026-11-10, 2026-11-18, 2026-12-31) | **Date:** 2026-08-22 | **Tags:** postgres, rls, neon, aws-cdk, railway, compose, aurora

## Context

[ADR-041](ADR-041-short-org-sql-unique-sandbox-rows.md) kept org SQL as short `SET LOCAL app.organization_id` transactions so policies could read `current_setting('app.organization_id', true)`. Tenant tables still used `getSystemDb()` and the runtime role was the table owner (`neondb_owner` / Compose `ctxpipe` / Aurora master `ctxpipe`). Owner roles inherit `BYPASSRLS` (`neondb_owner`, Compose/Aurora master `ctxpipe` as superuser), so `ENABLE ROW LEVEL SECURITY` alone would be theater on the migrate URL, and `FORCE ROW LEVEL SECURITY` is inert on those same owners. Drizzle kit cannot emit `FORCE`. ENABLE binds because the runtime role is not the owner. A `SECURITY DEFINER` webhook helper owned by the same role as the app would also see nothing useful under FORCE.

AWS self-hosters must keep the existing upgrade path: bump `@ctxpipe/aws-cdk` and `cdk deploy`. No new `CtxPipe` props, no operator `psql`, no second connection string in their CDK app.

## Decision

- **Two roles.** The table owner runs migrations. Runtime `ctxpipe_app` is `LOGIN`, **no `BYPASSRLS`**, owns nothing, and has DML + sequence grants. Backend, worker, and codesearch `DATABASE_URL` is the app role. Migrate keeps the owner URL.
- **`ENABLE` only** via Drizzle `pgTable.withRLS` + `pgPolicy` (`pnpm run db:generate`). Qual: `org_id = current_setting('app.organization_id', true)` (org_onboarding uses `organization_id`). No FORCE. The app is not owner, so ENABLE binds.
- **No boot probe.** Processes do not query `pg_roles` or write a sentinel workspace on start. Isolation is two live-DB tests on the existing migrate CI job (`src/db/rls-isolation.test.ts` as `ctxpipe_app` after owner migrate + grants). Default `pnpm test` excludes that file.
- Keep **`SET LOCAL`** (`set_config(..., true)`). No `SET SESSION`. No held client across I/O. No `app.rls_bypass`.
- **Webhook bootstrap** uses unRLS’d `connection_directory` (`connection_id`, `org_id`, `type`, external ids; no secrets). Look up the directory, then `withOrgDbContext` for tenant `connections`. No SECURITY DEFINER.
- **Tenant SQL** goes through `withOrgDbContext` / `orgSql` / `getOrgDb()`. Keep `getSystemDb()` for Better Auth tables, `organizations` slug lookup, `members`, `invitations`, `connection_directory`, and `audit_events` ([ADR-084](ADR-084-audit-log-in-postgres.md)). One exception (2027-01-02): the migrate step reads the organization ids of the tenant tables on the owner URL, to queue the purge of a deleted organization that still has a row (`deletedOrgsWithRows`).
- **No org GUC policies** on Better Auth tables, **`organizations`**, **`members`**, **`invitations`**, or LangGraph `checkpoint_*`. For `openworkflow.*`, see the revision 2026-12-31. Disk data stays in the folder of each repository under `REPO_CACHE_DIR` (`<scope name>`, [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md), decision 6).
- **AWS:** Secrets Manager keeps a `ctxpipe_app` password (generated once). The migrate task provisions the role and migrates as owner. Then a separate runtime secret gets the app URL. The `DATABASE_URL` secret of earlier releases keeps the owner URL, because the task definitions of earlier releases read it. Operators run `pnpm update @ctxpipe/aws-cdk` then `cdk deploy`. Image-tag-only rolls without a construct bump do not create the role.
- **Hosted Neon / Compose:** migrate creates `ctxpipe_app` in SQL. Terraform keeps only its password (`random_password`), not a Neon API role: the Neon API makes each role a member of `neon_superuser`, which has `BYPASSRLS`. Railway migrate uses the owner URL; app services use the app pooler URL. Compose migrate uses `ctxpipe`; app services use `ctxpipe_app`.

## Consequences

- Wrong `DATABASE_URL` (owner) does not fail boot; ENABLE is theater on that role. Compose / Railway / CDK already wire runtime services to `ctxpipe_app`. Rolling AWS deploys may keep old owner tasks until ECS replaces them.
- Missing GUC means tenant `SELECT`/`UPDATE`/`DELETE` return 0 and `INSERT` fails the policy. Helpers that ignored `rowCount` must fail closed.
- Webhooks that skip the directory cannot see `connections`. Directory rows are org-visible to any caller with the owner or app role — store no secrets there.
- One PR-preview pass after the role split is deploy verification (sign-in, list, webhook, index), not extra product-surface testing. The identity of `DATABASE_URL` changed.

## Alternatives considered

- **FORCE on the owner role** — Rejected; the migrate owners inherit `BYPASSRLS`, so FORCE is inert on Neon and on Compose/Aurora `ctxpipe`. ENABLE binds on `ctxpipe_app` because that role is not the owner and has no `BYPASSRLS`.
- **SECURITY DEFINER directory/webhook functions** — Rejected; same-owner DEFINER does not survive FORCE and is unnecessary once the directory table is unRLS’d.
- **New `CtxPipe` props / operator `psql` / a second URL in the CDK app** — Rejected; the construct rewrites the existing runtime secret.
- **`SET SESSION` or `app.rls_bypass`** — Rejected; transaction-mode poolers drop session GUCs, and a bypass GUC is another hole.
- **Boot refuse + seeded canary + dedicated isolation CI job** — Rejected; RLS is configuration (`ENABLE` + `ctxpipe_app` + `SET LOCAL`). A startup `pg_roles` probe and a sentinel `workspaces` row on every backend/worker wake (Railway sleep) is noise. Isolation belongs in two migrate-job tests, not a second Postgres CI job.

## Revision 2026-10-16: one migrate entry point, role modes, and rollback ([ADR-053](ADR-053-minor-upgrades-expand-only-sql-workspace-format.md))

- **One entry point.** Hosted, Compose and CDK run `bun run apps/backend/src/db/migrate.ts`. Hosted no longer runs `drizzle-kit migrate` directly, so it runs the same backfills as the other paths.
- **Role modes.** `provision-app-role.ts` stays in code. It is not a Drizzle migration.
  - (a) A password is given: create `ctxpipe_app`, or take back the groups and rights of a role that something else made. Then set the password and grant. Every deploy path uses this mode: Compose gives `POSTGRES_PASSWORD`, CDK gives the password from its secret, and hosted gives the Terraform password.
  - (b) No password, and the role exists: grants and `ALTER DEFAULT PRIVILEGES` only.
  - (c) No password, and no role: migrate stops with exit code 1 and prints the fix for each deploy path. Migrate never skips the role in silence.
- **Hosted order.** The password exists in Terraform state before migrate runs, and the app URL reaches the services only after migrate. Terraform forgets an earlier Neon API role and does not drop it.
- **Directory reconcile.** Code from before `connection_directory` writes `connections` only. So each migrate makes the directory agree with `connections` for every connection type: it adds and updates rows, and deletes rows with no connection. That closes the drift of each rollback window and each deploy window.
- **Rollback runbook.** To go back to the previous image, put back the previous image and the owner `DATABASE_URL` on every runtime service. Main code does not set `app.organization_id`, so on `ctxpipe_app` it sees no rows. On CDK, a rollback to the previous task definitions needs no secret change, because they read the owner URL secret. The minor sets no `NOT NULL` that main code breaks, so main code can write again on the owner URL.

### Alternatives considered (revision)

- **A Drizzle migration with `CREATE ROLE … NOLOGIN`:** rejected. The role needs a password and the safety checks.
- **Terraform `neon_role` for `ctxpipe_app`:** rejected. The Neon API makes the role a member of `neon_superuser`, so the safety check refuses it.
- **The app URL in the `DATABASE_URL` secret of earlier releases (CDK):** rejected. A rollback then starts the earlier tasks as `ctxpipe_app`, which sees no tenant rows.

## Revision 2026-11-10: hosted on AWS (ADR-061, in review, draft PR 632; [CTX-1217](https://linear.app/ctxpipe/issue/CTX-1217))

- **Hosted on AWS uses role mode (a).** Secrets Manager generates a new `ctxpipe_app` password for Aurora. The Neon password does not move: it belongs to a resource that goes away, and ADR-061 decision 12 gives new resources new values. The migrate task of `machines/hosted` (factory repo) runs as the Aurora master user, which owns the tables, and reads the password as `DATABASE_APP_PASSWORD`. The fix text of role mode (c) names this path before the Neon path. It keeps the Terraform `random_password` step of Neon until the cutover.
- **The cutover copy brings no role.** `copyDatabase` restores the Neon dump with `--no-owner --no-privileges`. Thus the Aurora master user owns every object, and no Neon role (`neon_superuser`, `neondb_owner`) or grant comes with the copy. Migrate then makes `ctxpipe_app` and its grants on Aurora. The contract test `src/db/copy-database.contract.test.ts` proves this order on two Postgres 17 servers with the role models of Neon and Aurora.
- **Neon until phase 7.** The Terraform `random_password` and `deploy.yaml` keep the Neon path until the cutover. Phase 7 ([CTX-1220](https://linear.app/ctxpipe/issue/CTX-1220)) deletes `infra/` with it.

## Revision 2026-11-18: an owner-rights view for an index that the policy blocks ([CTX-1380](https://linear.app/ctxpipe/issue/CTX-1380))

Under a policy, Postgres uses an index only for a condition that is leakproof. `tsvector @@ tsquery` and the other GIN operators are not leakproof, so the knowledge search read the tsvector of every chunk in scope as `ctxpipe_app` and took up to 59.7 s in production. On Aurora, only a superuser can mark a function leakproof.

- **The exception.** When a query of `ctxpipe_app` must use an index that the policy blocks, it can read the table through a view that runs with the owner's rights (not `security_invoker`, not `security_barrier`). The view's condition is the policy's condition, from `orgCondition` in `src/db/schema/org-rls.ts`, so the two cannot drift apart. `provisionAppRole` leaves the app role SELECT only on views, and the view has `WITH CASCADED CHECK OPTION`, so any write through it stays in the session's org. It shows only the columns that the query needs.
- **Use.** The indexed match is a `MATERIALIZED` CTE that reads only the view. A query that also reads a table with a policy does not use the index either. The CTE has no condition that a btree index can serve, because statistics are per table and a term that is common in other orgs makes a btree on the org look cheaper. The index holds the org and the Workspace with the match (btree_gin, `org_id COLLATE "C"` and `workspace_id COLLATE "C"`, the same equality, which no btree index holds). The CTE scans it once for each Workspace, with the Workspace id a constant, so the index always takes the Workspace as a condition and reads only the matches of the scope (CTX-1380). Only the named query reads the view, with built-in operators only: the view is not a security barrier, so a function in a query over it can see rows of other orgs before the org filter.
- **Proof.** A plan test as `ctxpipe_app` with sequential scans off (a full read is the one other path, right for a small table) requires the index with both conditions, before and after an analyze. Each migrate logs the plan as `ctxpipe_app` on the database's own statistics, with a synthetic org and no ANALYZE: whether the natural plan reads the table in full, and whether the index serves both conditions. The org isolation test of the feature passes as `ctxpipe_app`.
- **First use.** `workspace_knowledge_chunk_search` in `src/db/schema/workspaces.ts`, read by `lexicalCandidates` in `src/domain/workspaces/knowledge-search.ts`.

### Alternatives considered (revision)

- **`SECURITY DEFINER` function:** rejected. It needs all filters of the search as parameters, and the planner cannot see into it.
- **Mark `ts_match_vq` leakproof:** not possible on Aurora (superuser only), and it would change the operator for every table.
- **`BYPASSRLS` for `ctxpipe_app`:** rejected. It removes isolation everywhere.

## Revision 2026-12-31: a policy on the job history ([CTX-2557](https://linear.app/ctxpipe/issue/CTX-2557))

- **The policy.** `org_runs_only` applies to `openworkflow.workflow_runs` and `openworkflow.step_attempts`. In a transaction of an organization (`withOrgDbContext`), a statement reads, changes and adds only the runs whose input has its `orgId`, and only the step attempts of those runs. With no organization set, a transaction keeps every row: a worker takes the runs of all organizations, and OpenWorkflow uses its own connection.
- **Where.** `src/db/provision-job-history-policies.ts`, a step of migrate. OpenWorkflow owns the tables, so they are not in the Drizzle schema. On the runs the policy is restrictive, because the policy of the console ([ADR-074](ADR-074-operator-jobs-and-the-console-database-role.md)) is permissive and lets each other role through.
- **The first migrate checks.** The merge lease and the clean-up of code checkouts look up open runs in the transaction of an organization, so an open run with no `orgId` would not count there. When there is one that is not a job of the whole installation (`SYSTEM_WORKFLOWS`), migrate stops and makes no policy. `workflow-org-input.test.ts` fails for a workflow that requires no `orgId` and is not in that list.
- **Signals and schedules have no policy.** A signal carries only a name with an id and no data, and nothing uses schedules. No query of the product reads these tables, and the audit test finds a new one.
- **The rule for code.** A request or a tool reads the job history in `withOrgDbContext`. `src/db/get-org-db-audit.test.ts` lists each query that does not, with the reason; a new one fails the test until it runs in the transaction of an organization or gets an entry.
- **Cost.** The workers poll these tables. On 100,000 runs and 800,000 step attempts, as `ctxpipe_app`, the claim of a run took 2.18 ms (2.14 ms without the policy), and each other query took less than 0.1 ms more. `src/db/job-history-isolation.integration.test.ts` holds the plans: each poll uses an index, and a worker does not look up the run of a step attempt.
