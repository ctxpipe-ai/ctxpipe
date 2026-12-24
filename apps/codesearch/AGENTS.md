# Codesearch agent instructions

These instructions supplement the repository-root `AGENTS.md`.

## Service boundaries

- Codesearch is a Bun/Hono service that orchestrates Zoekt and SCIP indexing.
- Treat the backend-owned `repositories` schema as read-only except for the
  narrow indexing lifecycle updates already implemented here. Database
  migrations belong in `apps/backend`.
- Keep OpenAPI route schemas collocated with routes and use Zod validation.
- Before you change auth, indexing, admission or purge, read the backend docs
  [api-and-auth.md](../backend/docs/api-and-auth.md) (the signed JWT gives the
  org) and [ingestion.md](../backend/docs/ingestion.md).
- Use the fixed repository-cache and index path helpers rather than introducing
  new path conventions.
- **Zoekt hot/cold:** Durable shards live in `ZOEKT_INDEX_DIR` (cold).
  `zoekt-webserver` watches the sibling `zoekt-hot` directory (derived in
  `src/config/paths.ts` — no separate env var). Bun pins repos by symlink on
  `/search` and unloads after ~5 minutes idle. Do not write real shard files
  into hot.
- **S3 shard store** (hosted; design note on CTX-1215): when
  `CODESEARCH_SHARD_STORE=s3://bucket/prefix` is set, the Zoekt phase uploads
  the shards (`src/domain/store/shardStore.ts`). `zoekt-index` runs in the
  checkout sandbox and writes to a job folder in the `jobs` folder of its
  repository. The broker checks the shards, copies them to
  `<cold>/.build/<uuid>/` (`moveOutputsBack`), and the pin manager moves them
  into cold under the per-repo lock. `<cold>/.store/<name>.json` is the local manifest copy: it
  exists only while the cold shards are the uploaded ones. A pin of a name
  with no cold shard fetches it from S3 (the search returns 503 when the fetch
  does not finish in 8 s; the fetch continues). Below 20% free disk, eviction
  deletes the least recently pinned names that have a local manifest copy and
  are not pinned. The merged SCIP index uses the same store (kind `scip`,
  `src/domain/store/scipStore.ts`): `/merge-scip` uploads it, and a graph
  read fetches it when it is missing. `CODESEARCH_SHARD_STORE_READ_ONLY=true`
  (previews) fetches but never uploads, deletes or sweeps in S3, the sweep
  never reports `publishedMissing`, and shards built in the preview are never
  evicted. Any other value than `true`, `false` or unset stops the start. The
  flag is not the security boundary: on AWS (ADR-061) the preview codesearch
  task role may only get and list objects. Railway previews copy production
  variables, so do not set the store or AWS keys on a Railway codesearch.
  Unset means local only (Compose, self-host). Tests use `versitygw posix`
  (`src/test/s3Server.ts`).

## Logging (evlog)

- **Do not use `console.*`** in `apps/codesearch` TypeScript — logs must go through **evlog** ([`src/observability/logger.ts`](src/observability/logger.ts)).
- **Hono handlers**: use **`getLogger()`** (request-scoped via `evlog/hono`). Prefer structured `step` fields.
- **Domain / background code** without a request logger: use **`log`** from the same module (`log.info({ step, … })` / `log.error({ step, error, … })`).
- Long `/index` work: emit phase milestones and ~30s heartbeats (`codesearch.index.phase.*`) and call **`flushWorkflowLog()`** so events leave the process before the HTTP handler returns. Indexing log helper: [`src/observability/indexingLog.ts`](src/observability/indexingLog.ts).

- **Indexing work:** before you change or debug the indexing of a repository, read [docs/indexing-operations.md](docs/indexing-operations.md). It gives the phases and their logs, the TypeScript SCIP projects, the SCIP memory and cache, and what happens when Zoekt or SCIP fails.

## Testing

- Testing: [root AGENTS.md → Testing](../../AGENTS.md#testing).
- Vitest uses `src/test/setup-evlog.ts` (`initLogger({ enabled: false })`) via `test.setupFiles`. Never `vi.mock` `observability/logger.js`. If a test throws `getLogger: no logger in context`, wrap the production path in `withLogger` or run the helper inside `withLogger` in the test.
- Keep unit tests collocated with the code under `src/`.
- The default `pnpm --filter @ctxpipe/codesearch test` builds and runs the
  Docker-based Vitest suite.
- After significant ingest changes, run the manual Kubernetes memory gate from
  the repository root:

  ```bash
  pnpm --filter @ctxpipe/codesearch test:manual:kubernetes-memory
  ```

  Significant changes include Zoekt invocation, hot/cold pin management, SCIP
  indexer selection or concurrency, child-process/log handling, clone/checkout
  behavior, and index artifact creation. This expensive networked gate is
  intentionally excluded from the default test command. It must exit 0 without
  OOM/137, produce non-empty merged and language-specific `.scip` artifacts,
  write kubernetes shards only under cold `ZOEKT_INDEX_DIR`, and leave `zoekt-hot`
  empty (ingest must not pin).

- The gate currently keeps provisional `MEMORY_MAX=5670m` from the prior
  kubernetes@v1.36.3 calibration (~5158 MiB peak + 512 MiB headroom). Re-run the
  gate after hot/cold or ingest changes and update the ceiling from the
  printed peak before raising it — do not treat 5670m as a new-model
  calibration until that re-run lands.
- Re-run 2026-11-10 (CTX-1215): it passed, but the peak hit the
  ceiling (page cache counts): not a calibration.
