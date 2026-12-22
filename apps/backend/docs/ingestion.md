# Ingestion rules

Rules for repository ingestion, indexing, evidence and deletion.

## Ingestion does not round-trip per item
- **Rule:** Do not issue one Postgres or embedding round trip per extracted item, claim or object. Prefetch by deduplication key or claim triple in chunks, merge in memory, and write in batches. Embed in batches (`embedTexts` in `apps/backend/src/retrieval/embeddings/textEmbeddings.ts`). Long steps emit progress and `flushWorkflowLog`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

## Durable repository indexing and admission
- **Rule:** Durability belongs in OpenWorkflow step boundaries, and memory admission at process boundaries; do not add DIY codesearch or Postgres phase checkpoints or cross-step HTTP, Postgres or Redis leases. `repository-ingestion` runs the child workflow `repository-index` (clone-checkout, Zoekt (not fatal), detect-languages, `scip:${lang}` in parallel, merge-scip). A Zoekt failure returns `searchIndexOk: false`, and the parent marks `complete_with_issues` so ingestion v2 still runs. Codesearch phase APIs have no begin/end protocol: the in-process pipeline map stays across phases and is dropped on `merge-scip` or a fatal clone or detect response (an idle TTL reclaims abandoned holds). Overflow sleeps 30 s until a slot opens; do not escalate backoff or thread Retry-After, because this is a queue. Same-process index work may overlap, while purge takes a same-repository exclusive operation. Step badge writes are monotonic. Do not bump `repositories.updatedAt` as a heartbeat. After OpenWorkflow retries a crashed step, mark the run `failed`; do not reclaim `queued` or `running` by age.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

## Repository delete or unindex runs the durable repository-deletion workflow, never fire-and-forget cleanup
- **Rule:** durable `repository-deletion` OpenWorkflow — never fire-and-forget cleanup on the API inside one long `withOrgDbContext`. Steps: `prepare-purge` (evidence) → `mark-for-deletion` → `purge-codesearch` → `delete-row`. When a step changes its result, give it a new name: a durable run replays each recorded step by its name. Each delete path (the workflow and the organization delete) calls `deleteRepositoryWithCodesearchData`, the one copy of that order. Codesearch purges only a repository row of the org of the token that is marked `unindexing`, with the service token `sub=repo-purge:{repoId}`. A failed purge keeps the row, so a retry runs the same order. Codesearch refuses an index phase of an `unindexing` repository under the repository lock, so no index writes after the purge. Codesearch calls run outside the org PG txn. Attempt-scoped idempotency (`…:{updatedAt}`) so UI “Retry unindexing” starts a new run. Log nested/`AggregateError` via `formatUnknownError`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md; amended 2026-12-04 (CTX-1898, team lead: the purge needs the repository row, marked `unindexing`, so the row is deleted after the purge)

## Claim evidence source ids must be `extractor:repositoryId:…:targetHash`
- **Rule:** Every extractor's `sourceId` must contain `:${repositoryId}:` and end with `:${targetHash}`. `deriveLogicalSourceKey` only strips a *trailing* hash, so a hash placed mid-string makes every re-ingest append a new evidence row to the same claim; retraction and repository purge select evidence by the `:${repositoryId}:` needle plus a `(^|:)path(:|$)` segment regex, so an id without the repository id can never be retracted or purged. A claim extracted in one repository about another (e.g. context-repo PR mirror → source-repo File) must carry both repository ids and the warehouse file path as segments. Add a render→extract→dedup round-trip test for any new extractor.
- **Category:** convention
- **Date:** 2026-09-16
- **Source:** `github-pr-mirror` branch review; PR extract and `linkLocatedPaths` ids embedded the hash mid-string and omitted repository ids (`logicalSourceKey.ts`, `ingestionRetraction.ts`)

## A re-index at an unchanged tip is a partial ingest with an empty diff, so nothing is ever retracted
- **Rule:** `repository-ingestion` passes `fromHash = lastIngestedHash` to codesearch; when that commit is an ancestor of the target (including the same commit) the run is `partial`, and `retractIngestionForDiffPg` is a no-op without changed paths while the extractors still re-run over the whole repository. Non-deterministic (LLM) extractors then mint new dedup keys next to the old ones and the object count only grows. Treat "re-index" as `fullReingest: true` (no `fromHash`), have dedup touch every re-observed evidence row (`touchEvidenceBulk` bumps `observedAt`), and after a healthy full run sweep this repository's evidence observed before the index child's `indexedAt` (`retractUnobservedRepositoryEvidencePg`). Take the cutoff from an existing durable step result, not a new step: a new "started at" step executes late for runs already in flight when the worker is redeployed and would sweep the run's own evidence. Do not key the sweep on the commit hash: a re-index at an unchanged tip re-observes at the same hash as the stale rows. Never run the sweep on a degraded run (search/SCIP index failed). When judging a graph change, compare object counts across two runs at the same tip: growth means accumulation, not new knowledge.
- **Category:** reliability
- **Date:** 2026-09-17
- **Source:** `apps/codesearch/src/domain/indexing/phases.ts` mode decision; unchanged-tip re-index accumulated LLM naming drift until the full-ingest sweep landed

## Ingestion performance: memory first, then wall time, then cost
- **Rule:** When ingestion performance goals conflict, rank them: (1) peak memory and no out-of-memory failure, (2) wall time, (3) model cost. Fix with code and committed config only; do not add bigger instances or more workers. When the data shows that only infrastructure can remove a bottleneck, write that down as a recommendation with its cost. Measure a change with the ingestion validator and `graphQualityReport --compare`, and accept no quality regression.
- **Category:** product
- **Date:** 2026-10-10
- **Source:** team lead decision for the PR 280 ingestion performance work; it applies to ingestion v2 (ADR-052) too

## Ingest has no count limits; a byte or time limit keeps what fits and records the rest
- **Rule:** Do not limit an ingest step by a count of items (files, roots, importers, pages of a skill). A count limit cuts the real content of a large repository, often with no record, or makes the run plan nothing. Protect against a hostile repository with a byte or a time limit. That limit keeps the items that fit, in a stable order, and records each item that it cut (a `skipped` entry, a refused root with a log, or the next page of a cursor). When you remove a count limit from a path, add a byte limit there if no other byte limit bounds it. Examples: `fitResult` in `apps/backend/ingest-skills/discover-roots/scripts/roots-lib.mjs` and `packRootsWithin` in `apps/backend/src/domain/ingestion/ingestion-plan.ts`.
- **Category:** ingestion
- **Date:** 2026-11-22
- **Source:** CTO decision on the 300-file and 20-importer limits, which the lead applied to the root limits in CTX-1510 (PR #994)

## Do not reject a push or a write for Workspace content (case-only paths, bad files); fix the projection and the readers instead
- **Rule:** ctxpipe does not control every write to a Workspace repository. People and outside agents can commit to it directly, and ctxpipe is not in that loop. The state of ctxpipe is a projection of the git tree. So do not fix a content problem (for example, two paths that differ only in case) with a check on the ctxpipe write paths alone. Make the projection and the readers give a correct result for any tree that git can hold. A repair is optional: it is a normal commit, which the projection reads like any other commit. ctxpipe's own writes can still use one canonical form, but no rule depends on that.
- **Category:** architecture
- **Date:** 2026-11-26
- **Source:** CTO review of the case-duplicate pattern for the GitHub mirror cleanup (CTX-1691, CTX-1693)

## Ingestion fixes cover all orgs
- **Rule:** Do not tune ingestion (skills, limits, validator rules, gates) for only the org that you watch. Before you act on a finding or a fix, check it against the data of each org with ingestion v2 activity (the internal test org too) and against public fixture repositories. Group each telemetry query that motivates a change by org, and report the split. Prefer limits and rules from percentiles across orgs. Prove a change with a clean ingestion of more than one org and of a fixture repository.
- **Category:** ingestion
- **Date:** 2026-10-30
- **Source:** team lead warning while following the re-ingestion of one org: the repository shapes of one org are not the general case
