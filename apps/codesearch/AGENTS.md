# Codesearch agent instructions

These instructions supplement the repository-root `AGENTS.md`.

## Service boundaries

- Codesearch is a Bun/Hono service that orchestrates Zoekt and SCIP indexing.
- Treat the backend-owned `repositories` schema as read-only except for the
  narrow indexing lifecycle updates already implemented here. Database
  migrations belong in `apps/backend`.
- Keep OpenAPI route schemas collocated with routes and use Zod validation.
- Use the fixed repository-cache and index path helpers rather than introducing
  new path conventions.
- **Zoekt hot/cold:** Durable shards live in `ZOEKT_INDEX_DIR` (cold).
  `zoekt-webserver` watches the sibling `zoekt-hot` directory (derived in
  `src/config/paths.ts` — no separate env var). Bun pins repos by symlink on
  `/search` and unloads after ~5 minutes idle. Do not write real shard files
  into hot.
- **S3 shard store** (hosted; design note on CTX-1215): when
  `CODESEARCH_SHARD_STORE=s3://bucket/prefix` is set, the Zoekt phase uploads
  the shards (`src/domain/store/shardStore.ts`). `zoekt-index` writes to
  `<cold>/.build/<uuid>/`; the pin manager moves the files into cold under the
  per-repo lock. `<cold>/.store/<name>.json` is the local manifest copy: it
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

### Operator notes (ingestion)

- Durable ingestion uses OpenWorkflow **`repository-index`** child steps that call codesearch phase APIs (`/clone-checkout`, `/zoekt`, `/detect-languages`, `/scip/{lang}`, `/merge-scip`). Legacy monolithic `POST /:repoId/index` remains as a composer for non-OW callers.
- Quiet OpenRouter / empty Langfuse during a long job usually means the workflow is still in **codesearch index phases** (UI badge word **`indexing`**; Zoekt is step key **`indexing_search`** / step **6**), not idle.
- Look for `codesearch.index.phase.*` / `codesearch.index.queue.*` in codesearch logs and `repository-index.*` / `repository-ingestion.step.*` on the worker.
- OpenWorkflow step failures are logged to evlog as `repository-ingestion.step.<name>.attempt_failed` (and orchestrator `…child-failed`) — do not rely on the OpenWorkflow dashboard.
- Langfuse / LLM work starts at durable extract steps (`identify-roots`, `extract-kind:*`, `identify:*`) after retract (UI badge **`analyzing`** and later).
- **TypeScript SCIP projects:** every directory with a `tsconfig.json` (or only a `jsconfig.json`), including the root, is its own `scip-typescript` run, deepest first. A project with nested projects runs a derived `tsconfig.ctxpipe-scip.json` that also excludes their directories, so each file is indexed once. For the run, monorepo packages (`pnpm-workspace.yaml`, `package.json` `workspaces`, `lerna.json`) are symlinked into a root `node_modules` (so `extends: "@scope/tsconfig/…"` resolves without an install), and a root `package.json` is ensured (symbols never embed the checkout path); all of it is removed afterwards and replaced if a crash left it. Each child gets the Node heap of the SCIP memory rule below. Projects without inputs are skipped. When some projects fail, the shard still merges and the phase returns an `issue` that the repository shows as `complete_with_issues`; per-project `scip.typescript.project` spans and `codesearch.index.scip.typescript_project_failed` / `…typescript_projects` events carry the detail. When all fail, the phase fails, except in a repository whose only configs are nested and that has no workspace (e.g. a docs site in a Go repo), which soft-skips with an empty shard (`…typescript_soft_skipped`).
- **SCIP roots and clean skips:** rust-analyzer (each Cargo workspace root), scip-java (each Maven or Gradle root: a topmost folder with a Gradle file, or a `pom.xml` that no reactor lists in `<modules>`) and scip_dart (each `pubspec.yaml` package) run once per root, and the shards merge with the root as the path prefix. For Dart, the run writes `.dart_tool/package_config.json` in each package from the packages of the checkout (no download), and removes it afterwards. A clean skip is not a failure: the language gets an empty shard and no `issue`. Each skip emits `codesearch.index.scip.skipped` with `indexerId`, a `reason` code, and `root` when it is one root of several (`error` holds the tail of the output). The reasons: `no_compilation_database` (clang), `no_build_root`, `build_failed`, `no_semanticdb` and `kotlin_compiler_incompatible` (java). A root that does not fit in memory is a failure, not a skip. `codesearch.index.scip.<indexerId>_roots` counts the roots that indexed, skipped and failed.
- **SCIP memory:** one SCIP indexer process runs at a time (`withScipIndexerSlot`), in one of the `CODESEARCH_INDEXER_CONCURRENCY` process slots; `zoekt-index` can use the other slots. A waiting SCIP run holds no slot. The Node heap of `scip-python` and `scip-typescript` is 80% of the container, less the other users (`nodeIndexerHeapMb`). In a 6 GiB container with two slots, it is 2995 MB. `--no-global-caches` saves no memory: each TypeScript project has its own process (CTX-1837).
- **SCIP indexer cache:** `indexer-cache` beside `REPO_CACHE_DIR` holds the indexer caches and a temp dir per run (`src/domain/indexing/indexerCache.ts`). Above 20 GB, a SCIP slot start empties it.
- **Zoekt and SCIP optional:** the OW path continues extract after Zoekt and/or SCIP failure (`searchIndexOk: false` and/or `scipIndexOk: false` → `complete_with_issues`). Lexical search and/or graph tools may be empty; checkout and ast-grep still work. Clone failure remains fail-closed. Per-language SCIP failures merge surviving shards. Zoekt memory-fit failure skips SCIP langs (OW and legacy `POST /index`) to protect extract.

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
- Re-run of 2026-11-10 (the S3 cold tier, CTX-1215): the gate passed (exit 0,
  no OOM kill, hot empty), but the cgroup peak reached the 5670m ceiling
  (page cache counts), so it gives no new calibration. The ceiling stays
  provisional.
