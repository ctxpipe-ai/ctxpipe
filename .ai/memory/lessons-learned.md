# Lessons learned

Highest-priority confirmed rules for agents. Migrated from former `patterns.md` (ADR-024).

## Rules kept in agent instructions or ADRs

These lessons moved to the instructions that agents always read. Do not add them here again.

| Rule | Where it is now |
| --- | --- |
| Do not pull one-off values to globals; environment variables only for deployment or operator values | Root [AGENTS.md](../../AGENTS.md) Code style (details: Environment variables below) |
| US English and ASD-STE100; UI copy at about 80% strength | Root [AGENTS.md](../../AGENTS.md) Language |
| Stay on the current feature branch; sub-agent models; plans and tickets go to Linear and durable knowledge to `.ai/memory/`, not root `docs/` | Root [AGENTS.md](../../AGENTS.md) Git branches, Sub-agent models, Public docs |
| `pnpm dev`, `pnpm dev:infra`, `pnpm start`, portless | Root [AGENTS.md](../../AGENTS.md) Local development |
| Tests fake the environment, not our modules; proof uses a real collaborator | Root [AGENTS.md](../../AGENTS.md) Testing and the [tdd skill](../../.agents/skills/tdd/SKILL.md) |
| Markdown-only memory with capture skills | [ADR-024](decisions/ADR-024-markdown-only-local-memory-capture.md) and [`.agents/rules/ai-memory.md`](../../.agents/rules/ai-memory.md) |
| Memory capture hooks observe a person's prompt, a reply hook after the agent's reply only records that reply, and no hook runs at the start of a session; no capture hook continues a turn, and `finalize` is a retired no-op that prints `{}` | [ADR-024](decisions/ADR-024-markdown-only-local-memory-capture.md) Consequences, the two 2026-12-01 amendments, the capture-event amendment of 2026-12-12 and the CTX-2224 amendment of 2026-12-21 |
| `@hono/zod-openapi` routes, `/:orgSlug/api/v1`, `/.docs/openapi`, `@hono/mcp`, collocated Zod schemas, transactions, `db:generate` migrations | [apps/backend/AGENTS.md](../../apps/backend/AGENTS.md) |
| Codesearch Kubernetes memory gate | [apps/codesearch/AGENTS.md](../../apps/codesearch/AGENTS.md) |
| `rounded-md`, React Aria first, CSS-first responsive layout, selected chrome on the click, no shell remount | [apps/ui/AGENTS.md](../../apps/ui/AGENTS.md) |
| Pierre for the Files pane | [ADR-040](decisions/ADR-040-pierre-files-pane-chrome.md) |
| RLS with the `ctxpipe_app` role | [ADR-042](decisions/ADR-042-postgres-rls-app-role.md) |
| Harness-agnostic agent setup: shared content in `.agents/` and `AGENTS.md`, thin per-harness adapters; an orchestrator app starts Claude and Codex agents; Cursor stays dormant | [ADR-055](decisions/ADR-055-harness-agnostic-agent-setup.md) and root [AGENTS.md](../../AGENTS.md) |

## Entries

### Infrastructure networking (any provider)

Read this when you set up or change a deployment: Railway production or previews, AWS through `@ctxpipe-ai/aws-cdk`, Docker Compose, or a new host.

- **Internal calls use internal routes.** When one of our services calls another of our services, it uses the provider's private network address (for example `http://${{ui.RAILWAY_PRIVATE_DOMAIN}}:3002` on Railway, a VPC-internal address on AWS, the Compose service name in Docker). It never uses a public domain. A call through a public domain leaves the provider network and comes back through the edge: the provider bills it as egress, and it adds latency and a failure point. In October 2026 the PR 280 preview UI sent about 620 GB of public egress in one week for this reason.
- **Internal services have no public exposure.** Give a public domain, port or load balancer only to a service that users or outside systems must reach (today: the backend). Every other service (UI server, worker, codesearch, databases, Agent Vault) stays on the private network.
- **Previews match production.** A preview environment uses the same internal routes and the same public exposure as production. Do not add a public domain to a preview service as a workaround. Each Railway environment has its own private network, so a private domain in a preview reaches that preview's service.
- **Check after the first deploy.** Confirm that the private network is isolated per environment, and look at the egress metrics (`railway.network.tx` in HyperDX) after the first deploy.

### No environment variable for a feature toggle or internal logic; only for values that differ by deployment or that operators must set
- **Rule:** Use an environment variable only for a value that **differs by deployment** (dev, staging, production) or that **operators or customers must supply** (secrets, base URLs, resource limits for their infrastructure). Do **not** use one to toggle a **product feature** or **internal logic or defaults**; keep those in code or committed config. A public value that is not a secret (for example a JWKS endpoint) is a constant in code, unless an operator or tenant must supply it.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

### Lint with Oxlint and format with Oxfmt from the root configs, not nested configs
- **Rule:** Oxlint lints and Oxfmt formats the whole monorepo from the root `.oxlintrc.json` and `.oxfmtrc.json` (no nested configs). Run `pnpm lint`, `pnpm format:check`, and `pnpm format` from the root. Suppress a lint finding with `// oxlint-disable-next-line <rule> -- <reason>`. Oxfmt skips Markdown and YAML on purpose.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### No premature helper extraction
- **Rule:** keep single-use logic (truncation, slicing, small transforms) inline in the tool or node that needs it; only move to `src/lib` or a shared helper when a **second** call site exists
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md


### Avoid `unknown` as a default or escape-hatch type
- **Rule:** it is easy to follow with assertions or casts that drop compile-time safety; prefer concrete types, generics, Zod-validated shapes, or discriminated unions. Reserve `unknown` for true unknown external input only when it is immediately narrowed or parsed. **`any` disables checking entirely** — avoid except in unavoidable interop or documented patches (see @hono/zod-openapi notes above)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Architecture and tooling decisions are ADRs in .ai/memory/decisions, not repo adr folders
- **Rule:** in `.ai/memory/decisions/` for major tooling and architecture decisions (single source of truth; no repo `adr/` directories)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Fix a dependency's types with pnpm patch under patches/, never by editing node_modules
- **Rule:** via `pnpm patch` under `patches/` (not editing node_modules directly)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Every PR needs a changeset; changeset status fails when a package changed without one
- **Rule:** PRs run `changeset status --since=origin/main` (release-bot PRs are skipped); it fails when a versionable workspace package changed without a changeset ([ADR-020](decisions/ADR-020-changeset-ci-guard-policy.md)). Authors and reviewers pick the package: `@ctxpipe/aws-cdk` for app or deploy work, otherwise the changed publishable package under `packages/*`. CI does not verify package names. Keep private runnable examples (for example `@ctxpipe/aws-cdk-self-host`) in `.changeset/config.json` `ignore`, so release PRs do not change their versions. Do not rely on release-bot commits to `main`: the `@ctxpipe/aws-cdk` build writes the image tag into `lib/pinned-service-image-tag.js` at build and publish time, and no commit holds the tag.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### Share domain services between REST routes and MCP tools; do not duplicate logic
- **Rule:** shared between REST routes and MCP tools
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### IDs are TEXT <prefix>_<base32 uuidv7> made in lib/id.ts, not serial or random ids
- **Rule:** IDs are TEXT `<prefix>_<base32(uuidv7 bytes)>` (for example `repo_...`), made in `apps/backend/src/lib/id.ts` (uuid v7 and `@scure/base` base32nopad). Better Auth `advanced.database.generateId` delegates there after it maps the model to a type slug. `repositoryIdSchema` accepts the legacy `repo_[A-Z2-7]+` and the newer `repo_[0-9a-v]+` forms.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### The CLI is the unscoped ctxpipe package (npx ctxpipe) with explicit flags for agents and CI
- **Rule:** publish the unscoped `ctxpipe` package from `packages/cli`; primary entry is **`npx ctxpipe`**; human path `npx ctxpipe init`; agent/CI uses explicit flags (`--org`, `--agents`/`--client`, `--scope`, `--non-interactive`, `--json`, `--base-url`, …). Setup auth prefers **OS keychain** via `@napi-rs/keyring`, with file fallback under `~/.config/ctxpipe/` when keyring is unavailable. Full flag list per command: `npx ctxpipe <cmd> --help` (commander.js).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Memory hook candidates that are file-read telemetry
- **Rule:** Dismiss observe candidates whose excerpt is only `{file_path, content_length}` (or a glob/plan dump) of files already under `.ai/memory/` or `/opt/cursor/artifacts/plans/`. Those are Read-tool telemetry, not lessons. Do not copy them into `lessons-learned.md` or auto-write ADRs from hooks ([ADR-024](decisions/ADR-024-markdown-only-local-memory-capture.md)). Promote only user-confirmed facts via capture skills.
- **Category:** convention
- **Date:** 2026-08-19
- **Source:** PR #267 audit session (25 false-positive lesson candidates)

### `@ctxpipe/aws-cdk` self-host deploy ordering
- **Rule:** run Postgres migrations as an internal CloudFormation custom resource that launches ECS `MigrateTask` (`RunTask` + `DescribeTasks` polling), then add explicit dependencies from ECS services to that custom resource so app rollout waits for schema readiness; keep migration task definition output internal-only.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### `@ctxpipe/aws-cdk` auth secret ownership
- **Rule:** treat Better Auth `AUTH_SECRET` as construct-managed infrastructure secret; generate it in Secrets Manager and inject task env from a named JSON key (`AUTH_SECRET`) instead of requiring callers to pass secret values into CDK props/context.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### `@ctxpipe/aws-cdk` self-host upgrades stay `cdk deploy`
- **Rule:** AWS self-hosters pick up construct-managed infra (new DB roles, secret rewrites, migrate-time provisioning) by bumping `@ctxpipe/aws-cdk` and running `cdk deploy`. Do not add `CtxPipe` props, a second connection string in the operator CDK app, or operator `psql` for work the construct can do. When that operator-visible behavior changes, update [`packages/aws-cdk/README.md`](../../packages/aws-cdk/README.md) and `apps/docs` self-hosting upgrade/AWS pages so the story remains bump-package-then-deploy.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user requirement (RLS two-role split; candidate `2f0d95e99ba317d8`)

### `@ctxpipe/aws-cdk-self-host` CDK command orchestration
- **Rule:** define Turbo task `cdk:exec` with `dependsOn: ["^build"]` and wrap user-facing `pnpm cdk ...` to run through Turbo so workspace dependency `@ctxpipe/aws-cdk` is built automatically before synth/deploy/destroy flows.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Fix @hono/zod-openapi typing in the dependency patch; do not override createRoute in app code
- **Rule:** Do not override `createRoute` in app code. Fix typing in the dependency patch, with minimal const-generic and schema-inference relaxations that keep `c.req.valid("json")` typed. Keep request and response aligned: when you relax request-body typing, also relax the response `ExtractContent` (shared helper), or responses become `TypedResponse<never, ...>`. In declaration patches, do not index `Record<"schema", any>` (inference collapses to `any`); use `Record<"schema", infer Schema>` and infer input, output and content from `Schema`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### Connector OAuth popup completion
- **Rule:** when the backend owns an OAuth callback, return a tiny same-origin HTML relay that writes the result to `localStorage` and closes the popup; the opener should listen for the storage event and also poll for popup close before refreshing connector queries. Avoid routing popup completion through the full UI app unless the user intentionally continues setup inside that window.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Read connections.config through the Zod schema of its type, not ad hoc typeof checks
- **Rule:** read through the Zod schema for that `type` (e.g. `forgeConnectionConfigSchema` via `tryParseForgeConnectionConfig` or `parseForgeConnectionConfig`), not ad hoc `typeof`/`trim` on `Record<string, unknown>`. Centralize defaults and normalisation (trim, empty→null) in the schema with `preprocess`/`transform` where needed
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### New source connectors are git-native and follow Linear/Notion, not Confluence
- **Rule:** This is how to **build new control planes**; do not retrofit Linear, Notion, Slack or Confluence. Identity, encrypted secrets and repository binding live on `connections.config` jsonb ([ADR-018](decisions/ADR-018-unified-connections-table.md), [ADR-022](decisions/ADR-022-linear-connector-git-native-mirror.md), [ADR-023](decisions/ADR-023-notion-connector-git-native-mirror.md)). Do **not** copy Confluence's control plane (`*_sync_targets` tables, config-PR columns, channel or space catalogues in Postgres, dirty-entity flush tables); `confluence_sync_targets` stays as legacy Confluence only, and no new connector-specific tables. Connector **config** lives in `<slug>/config.yaml` and changes through a PR; **content** may commit to the target branch. Prefer Markdown. A connector that is thinner than a git-native mirror (for example Slack intent capture) stays thinner: omit `pendingConfig*`, `*/config.yaml` and config-push remirror unless the product has a reviewed scope file. Hosted and self-host run the same code; self-host traffic never goes through ctxpipe SaaS (no proxy, relay, gateway or hosted OAuth app). Process: [source-connectors skill](../../.agents/skills/source-connectors/SKILL.md).
- **Category:** convention
- **Date:** 2026-08-19
- **Source:** user direction after Linear, Notion, and Slack (PR #267); user correction during Slack `slack_sync_targets` unification (PR #267)

### Connector assets are durable git files
- **Rule:** Across existing and new source connectors, copy provider-declared file attachments and explicit embedded external media into deterministic git paths and rewrite Markdown to relative links ([ADR-028](decisions/ADR-028-git-native-connector-assets.md)). Ordinary hyperlinks and link-only attachment records stay links; Linear GitHub PR/commit references remain reference-only. Use the shared connector asset boundary: HTTPS + DNS-pinned public addresses for external media, provider credentials only on trusted hosts and stripped on cross-host redirects, 25 MiB per asset / 100 MiB per entity, safe fallback stubs, binary git-SHA no-op checks, and stale-asset pruning.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user-confirmed cross-connector image/file capture policy

### Scoped-mirror rebound with matching config.yaml starts content sync
- **Rule:** After context-repo delete/recreate or rebind, a `draft` binding whose `<slug>/config.yaml` already matches the selected scope must start `initial_sync` (no config PR, `configPrEnqueued: false`, UI honours that). A matching live scope stays a no-op. Applies to Linear, Notion, PagerDuty, and Confluence (Confluence also starts content from the config workflow when yaml is unchanged). Slack has no yaml PR. Ingest after a connector git write goes through `runConnectorRepositoryIngestionWorkflow` (that helper owns logger context).
- **Category:** convention
- **Date:** 2026-09-22
- **Source:** production Linear stall after ctxpipe-context recreate; copied to sibling scoped mirrors

### Connector product vs self-host docs
- **Rule:** each scoped-mirror connector (Linear, Notion, Confluence, PagerDuty) has a **hosted product page** at `apps/docs/content/docs/(guide)/connections/source-connectors/<slug>.mdx` and a **self-host operator page** at `apps/docs/content/docs/self-hosting/<slug>.mdx`. The shared setup flow (connect, add to Workspaces, merge the pull request), the sync model (webhooks, the daily full sync, **Sync now**), and the troubleshooting for all tools are on the Connections page (`connections/index.mdx`). Do not repeat them on a connector page. A hosted scoped-mirror page uses these headings in this order, for each one that has content: **What is mirrored**, **Connect <tool>** (only the steps that differ from the shared flow), **Source file**, **Files in the repository**, **Check the setup**, and **Troubleshooting**. A page can add a section that only its tool needs, for example the data-flow diagram and the prerequisites of Confluence, or how PagerDuty updates arrive. GitHub (a git source) and Slack (capture on request) use their own layouts. Add **Troubleshooting** only for problems that are specific to the tool; otherwise end the page with a link to `/docs/connections#troubleshooting`. The hosted page describes user setup. It does not tell how to create the provider OAuth app: that is on the self-host page, which links back to the hosted page. For a new connector, add the slug to `source-connectors/meta.json`, add a row to the connectors table in `connections/index.mdx`, and add a row to the table in `workspaces/settings.mdx#source-file-format` (path and scope keys).
- **Category:** convention
- **Date:** 2026-08-20, changed 2026-10-25 (CTX-1024: the shared content moved to the Connections page)
- **Source:** notion-docs branch; docs pass in PR #492

### Agent-callable tools only in src/tools, one *Tool export per file; helpers in src/lib
- **Rule:** Put only agent-callable tools in `src/tools`; shared helpers go in `src/lib` (or similar), and graph-specific instructions and nodes in `src/graphs/<graphName>/`. Each tool file exports only its single `*Tool` entry point (inline handler and schema). Serialize structured tool output to TOON before it goes to the LLM, to use fewer tokens.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (four entries)

### Org SQL is a short transaction; no SQL across I/O
- **Rule:** Call `initDb` once at startup and get the database through the AsyncLocalStorage helpers; do not pass it through request context. Tenant SQL goes through `withOrgDbContext` / `orgSql` / `getOrgDb()`: a short `BEGIN` + `SET LOCAL app.organization_id` + `COMMIT` on the transaction-mode pooler, which is the RLS hook. A nested same-org call reuses the open transaction; a nested call for another org, or with its own idle timeout, throws; an inner throw aborts the outer transaction (no savepoints) ([ADR-041](decisions/ADR-041-short-org-sql-unique-sandbox-rows.md), [ADR-042](decisions/ADR-042-postgres-rls-app-role.md)). `withSystemDbContext` / `getSystemDb()` is only for Better Auth tables, `organizations`, `members`, `invitations` and `connection_directory`. Never query tenant rows without an org filter in SQL (no post-filtering at runtime); routes use only the validated `c.get("orgId")`, with no header fallback. Prefer the Drizzle query API. Request middleware (`withNetworkOrgContext`) puts only the org id in AsyncLocalStorage; it opens no transaction. No SQL connection or transaction spans GitHub, sandbox provider, codesearch, FalkorDB, connector HTTP, model or embedding calls, or `enqueueWorkspace*`; those gateways call `assertNotInOrgDbContext()`. Two incidents show why: a polled connector status endpoint that called GitHub inside the request transaction left idle transactions, the pool timed out, and auth, MCP and connectors queued for 30–120 s; and `ctx_advisor` held a transaction across a 48–60 s model run until Postgres killed it (`Connection terminated unexpectedly`). Treat that error as a transaction-scope bug and do not swallow it. Status reads use stored or bounded-cache state, provider calls have short timeouts, and stable screens do not poll every few seconds. Do not `SET SESSION` on the pooled URL, hold a `PoolClient` until the response, add `connect()` retries, use session advisory locks or add a second lock pool; sandbox ownership is an expiring owner-token row.
- **Category:** convention
- **Date:** 2026-08-31
- **Source:** migrated from patterns.md (DB access, Query, Repository SQL safety); user correction (RLS is a hard requirement; lock pool caused DELETE 500; ADR-042 enablement); production Railway incident diagnosis (GitHub quota exhaustion, idle transaction termination, pg-pool acquisition timeouts); PR-304 preview black-box `ctx_advisor` tools/call on a newly created empty org

### Atlassian Forge install intent flow
- **Rule:** use org-scoped `POST /:orgSlug/api/v1/atlassian/installation` to set `forge_installations.status='pending'` + `installed_by_user_id`, enforce one pending per user via partial unique index, resolve webhook first by `cloud_id` then by installer-account join; keep UI status focused on `isLinked`/`isInstalled` and remove linked-site fields
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Atlassian multi-site ambiguity mitigation
- **Rule:** when Marketplace install can target different Confluence clouds under one Atlassian account, prefer explicit in-product/support documentation instructing admins to install on the intended cloud (URL `state` and post-event `accessible-resources` checks are insufficient here)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Atlassian Confluence config contract
- **Rule:** keep setup prerequisites and scope editing separate in UI, but persist both space scope and sync target through a single backend contract (`GET/POST /:orgSlug/api/v1/connectors/atlassian/config`); enqueue `confluence-sync-content` in OpenWorkflow after save and for Confluence webhooks (incremental mode).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Notion database mirror contract
- **Rule:** mirror each selected Notion data source as a database folder containing `index.md`, a generated `table.csv` aggregate, and canonical per-row `rows/<row>/index.md` files with row-local `assets/` ([ADR-028](decisions/ADR-028-git-native-connector-assets.md)). Keep row Markdown as the retrieval-friendly source of page properties, body content, and relative asset links; treat CSV as a human-readable tabular companion.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### OpenRouter model tiers: keep the fast, medium and high MODEL_*_NAME defaults of OpenRouter settings; do not revert them
- **Rule:** when the model settings choose OpenRouter (`MODEL_PROVIDER=openrouter`, or `openai-like` with a URL on `openrouter.ai`), unset `MODEL_*_NAME` defaults are fast `openai/gpt-6-luna?reasoning.effort=high`, medium `openai/gpt-6-luna?reasoning.effort=xhigh`, and high `openai/gpt-6-luna?reasoning.effort=xhigh`. The fast tier is the low slot. Do not revert these to GPT-5.6 Terra. No other provider gets them ([CTX-2079](https://linear.app/ctxpipe/issue/CTX-2079)): Bedrock has its own fast default (`BEDROCK_DEFAULT_FAST_MODEL`), and each other provider must set `MODEL_FAST_NAME`. The OpenRouter tier table lives only in `modelTierSpecs.ts` (`tierModelNames`). `packages/aws-cdk/src/internal/knowledge-plane-settings.ts` holds the Bedrock default and the rule of which provider has defaults (`tierDefaultsProvider`, `missingModelSettings`). Workspace chat reads the tiers from `tierModelNames`. Do not add a second table of model ids.
- **Category:** convention
- **Date:** 2026-09-28
- **Source:** product default model update; amended 2026-12-21 (CTX-2079, CTO: no self-host default points at OpenRouter)

### Ingestion does not round-trip per item
- **Rule:** Do not issue one Postgres or embedding round trip per extracted item, claim or object. Prefetch by deduplication key or claim triple in chunks, merge in memory, and write in batches. Embed in batches (`embedTexts` in `apps/backend/src/retrieval/embeddings/textEmbeddings.ts`). Long steps emit progress and `flushWorkflowLog`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

### Durable repository indexing and admission
- **Rule:** Durability belongs in OpenWorkflow step boundaries, and memory admission at process boundaries; do not add DIY codesearch or Postgres phase checkpoints or cross-step HTTP, Postgres or Redis leases. `repository-ingestion` runs the child workflow `repository-index` (clone-checkout, Zoekt (not fatal), detect-languages, `scip:${lang}` in parallel, merge-scip). A Zoekt failure returns `searchIndexOk: false`, and the parent marks `complete_with_issues` so ingestion v2 still runs. Codesearch phase APIs have no begin/end protocol: the in-process pipeline map stays across phases and is dropped on `merge-scip` or a fatal clone or detect response (an idle TTL reclaims abandoned holds). Overflow sleeps 30 s until a slot opens; do not escalate backoff or thread Retry-After, because this is a queue. Same-process index work may overlap, while purge takes a same-repository exclusive operation. Step badge writes are monotonic. Do not bump `repositories.updatedAt` as a heartbeat. After OpenWorkflow retries a crashed step, mark the run `failed`; do not reclaim `queued` or `running` by age.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

### Ingestion Postgres pool hygiene
- **Rule:** do not wrap a whole ingestion phase in one `withOrgDbContext`. Use short transactions per chunk or per phase. `setIngestionIndexingStep` must reuse `tryGetOrgDb()` when already in org context (parallel identify fan-out otherwise stamps out N pool checkouts). Treat Node `AggregateError` with nested `ETIMEDOUT` and pg `timeout exceeded when trying to connect` as transient in `isTransientDbConnectionError` (walk `AggregateError.errors`, not only `.cause`).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Repository delete or unindex runs the durable repository-deletion workflow, never fire-and-forget cleanup
- **Rule:** durable `repository-deletion` OpenWorkflow — never fire-and-forget cleanup on the API inside one long `withOrgDbContext`. Steps: `prepare-purge` (evidence) → `mark-for-deletion` → `purge-codesearch` → `delete-row`. When a step changes its result, give it a new name: a durable run replays each recorded step by its name. Each delete path (the workflow and the organization delete) calls `deleteRepositoryWithCodesearchData`, the one copy of that order. Codesearch purges only a repository row of the org of the token that is marked `unindexing`, with the service token `sub=repo-purge:{repoId}`. A failed purge keeps the row, so a retry runs the same order. Codesearch refuses an index phase of an `unindexing` repository under the repository lock, so no index writes after the purge. Codesearch calls run outside the org PG txn. Attempt-scoped idempotency (`…:{updatedAt}`) so UI “Retry unindexing” starts a new run. Log nested/`AggregateError` via `formatUnknownError`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md; amended 2026-12-04 (CTX-1898, team lead: the purge needs the repository row, marked `unindexing`, so the row is deleted after the purge)

### `purgeRepositoryEvidencePg` must be set-based
- **Rule:** after chunked evidence delete, prefetch remaining evidence once, bulk-`DELETE` fully-owned claims + set-based orphan objects (`NOT EXISTS` claim refs). Only multi-source residuals get confidence updates. Do not per-claim `reconcileClaimAfterEvidenceChange` for repo purge (N+1; ~1s/claim on Neon). Partial-ingest path may still use per-claim reconcile.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Better Auth UI (apps/ui)
- **Rule:** Public `/` stays light; auth and account pages are under `/.auth/*`; org settings are under `/$organizationSlug/organization/$organizationView`; use the `@daveyplate/better-auth-ui` containers. They show the social providers from the backend config, so a new provider needs no UI change.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

### No code default for AUTH_SECRET; require it from the environment, at least 32 characters
- **Rule:** no code-level default `AUTH_SECRET`; require explicit env, minimum 32 characters
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Better Auth trusted origins: strict same-origin when AUTH_ALLOWED_ORIGINS is unset
- **Rule:** when `AUTH_ALLOWED_ORIGINS` unset, restrict to strict same-origin from auth base URL; for `/.auth/*` resolve auth config by request origin for self-hosted deployments
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Better Auth tooling owns the auth tables; do not hand-write them as Drizzle schema
- **Rule:** Better Auth tooling manages the auth database objects; do not hand-write them as Drizzle schema. The generated Drizzle exports are in `apps/backend/src/db/schema/auth.ts`; compose them in `schema.ts` and pass `{ ...schema, ...relations }` to `drizzleAdapter(...)` for plural auth models.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

### Codesearch gets the org from a signed backend JWT claim, never from a mock or a request field
- **Rule:** backend signs short-lived EdDSA bearer JWTs for codesearch with its private key and a `kid` ([ADR-080](decisions/ADR-080-codesearch-tokens-signed-with-an-ed25519-key.md)); codesearch validates signature (public keys only) + issuer + audience, scopes repo access by `orgId` claim (no `MOCK_ORG_ID`)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Agent tool schemas never accept orgId; take the org from the trusted session context
- **Rule:** LLM tool schemas must not accept `orgId`; tools get org from trusted Hono context via `getContext()` → `session.activeOrganizationId`, then apply SQL org filters
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### UI icons and favicon
- **Rule:** Icon files in `apps/ui/public/icons` are URL-safe lowercase kebab-case with a `-<width>x<height>` suffix before the extension. The favicon is `apps/ui/public/favicon.ico`; `manifest.json` refers to it and to the `icons/...` PNGs. If `sips` cannot make the `.ico`, generate it from the 512 PNG with Python Pillow, with sizes 16/24/32/48/64.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### TanStack devtools only in dev: devtools() in vite.config and gate the component on import.meta.env.DEV
- **Rule:** keep `devtools()` in `vite.config.ts` (strips from prod); gate `<TanStackDevtools />` in routes with `import.meta.env.DEV`
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Put tests and stories next to the code they test under src/, no top-level test folders
- **Rule:** Tests and stories are next to the code they test, under `src/`; there is no top-level `src/stories` or generic `src/test`. In `apps/ui`, use Vitest and Testing Library for logic and component tests, and Storybook for visual checks and exploration.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

### UI component file organization
- **Rule:** one component per file unless trivial sub-component colocated in same file
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Use @tabler/icons-react for UI icons, not lucide-react
- **Rule:** use `@tabler/icons-react` (not lucide-react); map Tabler `Icon*` names semantically from prior Lucide glyphs; keep size/class/ARIA props
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Authenticated org pages render inside AppShell; /.auth pages render outside it
- **Rule:** authenticated org/settings inside `AppShell` (two-column flex; SideNav + main); unauthenticated `/.auth/*` outside shell
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Do not expose internal state or storage keys as component props for tests or stories
- **Rule:** do not expose internal state/persistence (e.g. localStorage keys) as public props for testing/story convenience; drive variations via interaction/wrappers
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### In host dev the UI runs under Turbo; read warnings in the Vite terminal, no Compose UI service
- **Rule:** during host dev, UI runs under Turbo; rely on the Vite terminal for warnings (no separate Compose UI service)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### React data fetching (apps/ui):
- **Rule:** Do **not** use `useEffect` for **data loading**. In general prefer **`useQuery`** from **TanStack Query** — especially when fetching from an **API or server**. In **rare** cases (e.g. configuration read directly from the **UI server runtime**), a **TanStack Router route loader** (optionally with **`createServerFn`**) is acceptable. `useEffect` is still for **non–data-loading** browser work (e.g. third-party SDK `init`, DOM subscriptions).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### Browser telemetry goes through the same-origin /.otel proxy with runtime env on the UI server; never rebuild the UI image for it
- **Rule:** Self-hosters set runtime env on the UI server and do not rebuild the UI image for telemetry. Config is resolved in the root route loader. The browser posts only to same-origin `/.otel`. The UI server holds the collector URL and ingest key. See ADR-038 (supersedes ADR-017).
- **Category:** convention
- **Date:** 2026-09-26
- **Source:** PR-343: Amplitude replaced by HyperDX RUM

### Mount explicit backend routes first; the UI proxy catch-all registers last
- **Rule:** mount explicit backend routes first. `registerUiRoutes` (`apps/backend/src/routes/ui.ts`), called last in `app.ts`, adds the final `app.all("*")` that proxies unknown paths to `UI_PROXY_URL` with Hono `proxy()`; it aborts after `UI_PROXY_TIMEOUT_MS` (15 s) and returns 504. The auth middleware is in `withAuth.ts` (`withCookieAuth`, `withBearerAuth`, `requireAuth`, `withNetworkOrgContext`) and is applied with `.use("*", …)` in `src/routes/v1/index.ts`. Global middleware does no path-prefix checks.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

### GitHub install leads to a Workspace destination
- **Rule:** The GitHub App install grants **access** only. After install, tell the user the connection is complete, then offer: create a Workspace, add repositories to an existing one (listed), or close the wizard. Do **not** explain that the connection is organization-wide or that repositories are linked per Workspace, and do not show an org-wide ingest picker. Repositories are linked from Workspace Settings. The repository picker list (`GithubRepoPickerList`) is a nested `max-h-96` scroller with `useVirtualizer`, not RAC `GridList`; selection is a `Set` of GitHub ids, and a toggle must not rebuild it from the visible slice. Verify large lists with Storybook and MSW, not with a database or GitHub seed script.
- **Category:** product
- **Date:** 2026-08-22
- **Source:** repo-page-ux (2026-08-13); user correction (GitHub workspace destination, candidate `ba616391f38e94cf`)

### Connect GitHub is one step
- **Rule:** Connect GitHub is one flow. The popup opens the App install. If the user's linked GitHub account does not show access to the installation, the opener goes to GitHub's App authorization (one time, no account link), and the backend callback attaches the installation (CTX-1429). Do not add a second ctxpipe page that asks the user to connect or link GitHub. Proof of installation access is not the login link: a GitHub account that is the sign-in of another ctxpipe user can still connect GitHub.
- **Category:** product
- **Date:** 2026-10-19
- **Source:** user correction after a PR 280 retest (the single step from `f52640644` was removed in `767082725` and restored); revised 2026-11-20 for the one-time App authorization (CTX-1429)

### Product UI skills vs marketing frontend-design
- **Rule:** Do not install Anthropic `frontend-design` (or similar marketing taste skills) as always-on for `apps/ui`. Use first-party [product-ui](../../.agents/skills/product-ui/SKILL.md) + [DESIGN.md](../../apps/ui/DESIGN.md). Do not paste copyrighted book prose or figures (including Refactoring UI) into skills or the repo; encode tactics as house yes/no rules in our own words.
- **Category:** convention
- **Date:** 2026-08-15
- **Source:** ui-design-skills research / product-ui skill

### Scope shared UI class helpers
- **Rule:** when iterating on one region of a surface (footer vs list, one panel vs another), do **not** put hover/focus/outline experiments on shared class helpers that restyle siblings. Keep shared layout tokens shared; keep region-only treatments on region helpers.
- **Category:** convention
- **Date:** 2026-08-18
- **Source:** SideNav polish session (generalized)

### Focus and hover rings
- **Rule:** The keyboard focus ring is `outline-2` / `outline-offset-1` / `outline-teal-400/60`, with `focus-visible:relative focus-visible:z-10` so it is above neighbors. Tokens: [`apps/ui/src/lib/focus-styles.ts`](../../apps/ui/src/lib/focus-styles.ts) (`focusVisibleClassName`, `focusVisibleRingClassName`, RAC `focusRing`). Do not use `outline-none` where you need a ring: it sets `outline-style: none`, so later outline color utilities paint nothing. Use `outline-solid outline-0` (or a transparent width that is always on) and change only the color on `hover` / `focus-visible`; an outline that appears only on hover flashes a bright default ring. Soft hover washes stay separate and must survive the focus style. At edges, trade padding for equal margin so the ring stays in the viewport; do not let a parent `overflow-hidden` clip rings (clip labels locally). A nested focusable has the same radius as the painted hit target. A resize splitter has no focus box: it uses the same line as hover, and arrow keys move it.
- **Category:** pattern
- **Date:** 2026-08-18
- **Source:** SideNav polish session (generalized; two entries)

### Do not squash migrations already applied to PR Neon
- **Rule:** PR preview DBs are reused (`preview/pr-N` from production, not reset each deploy). Deleting applied Drizzle folders and regenerating the same DDL under a new tag re-runs `CREATE UNIQUE INDEX` and fails with `42P07`. Keep the original folders, or make the replacement DDL idempotent (`IF NOT EXISTS`) like `clean_lyja` / `smart_nextwave`. Never squash unreleased history that a long-lived PR branch may already have applied. To fix a wrong data step in a migration that never reached `main`, you may edit that migration in place, because production never ran it. A preview database that already ran it keeps its old result; treat that as test data, not as a reason for a second migration.
- **Category:** convention
- **Date:** 2026-08-19 (in-place edit rule added 2026-10-12)
- **Source:** slack-connector PR deploy (`connections_slack_team_id_uq` already exists); team lead decision on the PR 280 Workspace-link migration fix

### Slack Events API bot green-dot is an app-settings toggle
- **Rule:** HTTP Events API bots are grey until **Always Show My Bot as Online** is on in [api.slack.com/apps](https://api.slack.com/apps) → **App Home** / **Bot Users** (Marketplace apps: Live App Settings). Slack then sets `always_active: true`; clients show a green dot even though `presence` stays `away`. `users.setPresence` cannot force a bot online. Socket Mode does **not** restore RTM-style connected=green and is the wrong production delivery path (Marketplace requires HTTP). Leave Socket Mode **off** for ctxpipe (`POST /api/v1/webhook/slack`). The toggle is a liveness lie — same one Claude/Cursor use — not a second event-delivery protocol.
- **Category:** convention
- **Date:** 2026-08-20
- **Source:** user feedback after first successful Slack capture (PR-267); Slack [presence docs](https://docs.slack.dev/apis/web-api/user-presence-and-status) Events API bots section

### Slack Events ACK first; the first status is the worker
- **Rule:** After signature, event-shape and installed-connection checks, return HTTP 200 to Slack before you await OpenWorkflow or Postgres. An awaited enqueue can pass Slack's deadline of about three seconds and cause 499 retries; on PR previews each retry can wake and replace a booting worker. Enqueue asynchronously, publish a terminal status when the enqueue fails, and debounce worker wakes past the retry burst. **ctx| agent working…** comes from `slack-mention-agent`, not from the webhook, so on a sleeping PR worker the first status takes 10–20 s of boot (a warm worker takes about 1–3 s). Do not diagnose that delay as slow Slack Events. For a faster first status, post it from the webhook (the bot token is on that request) and let the job `chat.update` it.
- **Category:** workflow
- **Date:** 2026-08-20
- **Source:** slack-connector PR-267 live diagnosis (499 webhook retries and three replacing worker deploys); user feedback after first successful Slack capture (PR-267)

### Proof of a Slack capture
- **Rule:** The Event Subscriptions Request URL is one setting for the whole Slack app, not one per install, so OAuth can succeed against a PR `AUTH_BASE_URL` while `app_mention` still goes to production (or nowhere). To test on a PR environment, point the URL at that environment's `/api/v1/webhook/slack` and mention the bot through autocomplete. `POST /api/v1/webhook/slack` returns 200 for skipped events, a dead worker and a good enqueue, and `GET …/connectors` 200 or `status === installed` only means Postgres has an installed row. A working capture shows all three: a **new** webhook POST after the mention, **ctx| agent working…** in the thread, and a git commit under `slack/`. After a reconnect, no new webhook means the message was not an `app_mention`. `chat.postMessage` swallows `not_in_channel`, so you get silence, not an error.
- **Category:** workflow
- **Date:** 2026-08-19
- **Source:** slack-connector live test (PR-267; zero webhook logs on mention); slack-connector PR-267 live debug (no webhook after the rebind)

### Railway PR preview UI is not production’s UI
- **Rule:** `https://backend-pr-N.up.railway.app` can serve main even when Railway reports the PR UI image SUCCESS, because a production roll can overwrite the PR UI image (see below). The private domain is not the cause: each Railway environment has its own private network, so backend `UI_PROXY_URL=http://${{ui.RAILWAY_PRIVATE_DOMAIN}}:3002` reaches this PR's UI, as in production. Do not give the preview UI a public domain. A public `UI_PROXY_URL` sends each proxied page load out through the edge and back, which Railway bills as UI egress. Smoke-test by comparing the proxied `/assets/main-*.js` hash to `app.ctxpipe.ai` (identical hash = production leak) and grepping the **JS bundle** for a branch-only route (`ws/$workspaceSlug` / `_orgSlug.ws._workspaceSlug`, fixed-string `grep -Fq` in single quotes under `set -u`). Do **not** grep `/` HTML — TanStack SSR of `/` only serializes matched routes, so a correct PR UI fails that canary too. Separately: production Terraform `railway_service.source_image` is service-global; provider `Update()` runs `serviceConnect` + `redeployAllInstances` and overwrites every `pr-*` instance. Ignore `source_image` after create; roll images with environment-scoped GraphQL (`serviceInstanceUpdate` on production or `pr-N` only), then assert each `pr-*` ui/backend `source.image` is still `pr-N-*` (fail if it equals this production SHA or `latest`). Cursor Agent pushes often skip `pull_request` `synchronize`; PR Deploy and CI also run on `push` to the PR branch. **Do not `cancel-in-progress` PR Deploy** — cancelling the GH job leaves Railway still DEPLOYING; the next run times out on leftover rolls and never reaches the UI canary. Cancelled Actions ≠ cancelled Railway. Do not wrap the whole GraphQL deploy script in `nick-fields/retry` (that stacks a second `serviceInstanceDeployV2` on a still-DEPLOYING instance); retry GraphQL HTTP only; stop in-flight deployments before a new roll; treat serverless `SLEEPING` as success. Railway canvas image tags and Terraform plans for production `source_image` are not the preview. UI Nitro SSR must use runtime `AUTH_BASE_URL` (the preview backend origin), not Docker-baked `VITE_PUBLIC_API_URL=http://localhost:3000`.
- **Category:** workflow
- **Date:** 2026-08-22
- **Source:** PR-280 served `main-D0MgC9_q.js` (same as app.ctxpipe.ai) after a streak of cancelled PR Deploys + production Deploy; HTML `ws/$workspaceSlug` canary cannot see the JS route tree

### PR preview services sleep; check that first
- **Rule:** On Railway `pr-N`, codesearch often sleeps minutes after boot, and GitHub ingest then fails (connection refused, job killed). The worker idle-exits after `OPENWORKFLOW_IDLE_EXIT_SECONDS` (180 on previews) with a clean shutdown, so `environment_status` still shows SUCCESS; proof of a restart is a **new deploy timestamp**. The backend wakes the worker with `serviceInstanceDeployV2` after an enqueue (`railway-wake.ts`); no new worker deploy means the job did not run. A sleeping backend can take about 12 s to accept a Slack event, which is past Slack's deadline, so wake the backend and the worker **before** you mention the bot. `worker-supervisor.ts` decides idle from `workflow_runs` / `step_attempts` in the worker's own OpenWorkflow namespace (`preview-pr-N`, through `openWorkflowNamespaceId`); a query pinned to `default` sees an idle system during ingests, and nothing wakes the worker again. When a preview looks paused, look for runs with `available_at` in the past and `worker_id` null before you suspect codesearch or FalkorDB. Do not call a failed status a connector bug before you check sleep.
- **Category:** workflow
- **Date:** 2026-09-17
- **Source:** slack-connector PR-267 (codesearch stopped; worker idle-exit with no wake deploy); preview idle-exit while `repository-ingestion` runs sat unclaimed in a non-default namespace

### Slack channel-top-level mention is not a channel capture
- **Rule:** Capture requires `event.thread_ts` (a mention **inside** an existing thread). A channel-top-level `@bot capture` has no `thread_ts`; do **not** collapse to mention `ts` and snapshot the invocation. The webhook posts a refusal in-thread and does not enqueue `slack-mention-agent`. Mentioning on the channel-visible parent of a thread is the same signal (Slack omits `thread_ts`); tell the user to reply in the thread. Do not treat a success status on a channel-top-level mention as proof of engineering context.
- **Category:** workflow
- **Date:** 2026-08-20
- **Source:** user correction after `@ctxpipe-dev capture` in-channel (PR-267); git wrote the invocation, not the discussion

### GitHub App credential precedence and PEM validation
- **Rule:** GitHub writes resolve complete encrypted credentials from the selected `connections.config` **before** falling back to `GITHUB_PRIVATE_KEY`. Changing the worker environment does not repair a malformed `privateKeyEnc`; the backfill intentionally only fills rows where it is absent. Validate both the environment key and the decrypted per-connection key with `crypto.createPrivateKey()` without printing either secret. Repair an existing bad row through explicit credential rotation, not a blanket backfill.
- **Category:** convention
- **Date:** 2026-08-19
- **Source:** slack-connector PR-267 live diagnosis (`SlackTest` environment PEM valid; stored connection PEM failed with `ERR_OSSL_NO_START_LINE`)

### Distributed OAuth connectors require a clean external-workspace acceptance test
- **Rule:** Never treat a provider workspace that already hosts the development app as proof that a new customer installation works. OAuth grants can be workspace-specific, additive, and contaminated by dashboard installs or earlier re-authorisations; Slack can also silently suppress Events API delivery when the installed token lacks an event scope. Before shipping a distributed connector, install it through the product OAuth flow into a fresh second workspace, inspect the returned and live token scopes, exercise the real webhook-to-durable-output path, and test re-authorisation after a required scope changes. Keep provider app configuration in a committed manifest and CI-check its scopes against the backend request.
- **Category:** testing
- **Date:** 2026-08-21
- **Source:** user-confirmed Slack connector production incident (ctxpipe workspace passed because its historical grant masked a fresh installation in a second workspace)

### Workspace add is + from GitHub, uniqueness only
- **Rule:** Creating a Workspace is click **+** → pick a GitHub repo → go. The only extra check is whether a Workspace already uses that repo as its workspace repository (return the existing row). Do **not** auto-create Workspaces from Linear/Notion/Confluence/Slack dests at runtime. Existing dest Workspaces are a one-shot SQL migrate. Do not add sourcing-repo, unbind-first, or identity-FK special cases to that flow.
- **Category:** product
- **Date:** 2026-08-20
- **Source:** user correction (git-backed workspaces add flow)

### Product row backfills are SQL, not OpenWorkflow enqueue
- **Rule:** Fill existing product rows with SQL in a custom migration (the `drizzle-migrations` skill, "Data backfills"). Do not copy `t08_enqueue_scip_migration_workflows` (`INSERT INTO openworkflow.workflow_runs`) for product data backfills. That migration existed to reindex every repo. Dest Workspace create/link is `INSERT` into `workspaces` / `workspace_linked_repositories` only — no job start from `db:migrate`.
- **Category:** convention
- **Date:** 2026-08-20
- **Source:** user correction (git-backed workspaces dest backfill); amended 2026-12-01 (CTX-1853, team lead: points to the data-backfill steps of the drizzle-migrations skill)

### Region loading is a skeleton; process loading is the teal bar
- **Rule:** A wait whose populated UI is a list, tree, thread, or pane uses `Skeleton` / `SkeletonRow` that matches those rows — not `"Loading…"` and not a centered spinner. Long jobs or unknown structure (hydrate, OAuth wait, discovery) use `InlineLoader`. Button mutations use `isPending`. In-progress status on a known entity is a pulse-dot plus the word. Every fetch surface ships a `Loading` (or `Checking` / `Hydrating`) story with `delay("infinite")`.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** skeleton loading backfill (Operate UI audit)

### Product HTTP goes through the UI API gateway
- **Rule:** Every product HTTP call in `apps/ui` goes through `apiFetch` / `readApiJson` (`apps/ui/src/lib/api-result.ts`). Bare `fetch` + `if (!res.ok) throw` is a bug. Hono clients (`getApiClient`, `client`) and `auth-ssr` use `apiFetch`. `readApiJson` treats listed `emptyOn` statuses (409/404 only where that is already the contract) as data; every other `!ok` is `ApiError` with `status`. QueryClient default `retry` is `retryQuery`: at most one retry, only for `status === 0` or `>= 500` — never 4xx. Every `refetchInterval` uses `pollWhileOk` (or equivalent: stop on error). Loaders/`beforeLoad` may `await` only queries required to choose the route; landing-region warmup only when that region can succeed. The backend UI proxy aborts at 15s and returns 504. No env flag for these timeouts.
- **Category:** convention
- **Date:** 2026-08-22
- **Source:** workspace document-path 502 (files/tree 409 retried on SSR; connectors status 500 polled)

### Prefer named Tailwind utilities over arbitrary values
- **Rule:** Use the Tailwind scale (`tracking-tighter`, `p-2`, `text-sm`, `gap-3`). Write `tracking-[-0.5px]`, `text-[15px]`, or `p-[13px]` only when no named token is close.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user correction (Workspaces nav label tracking)

### Workspace OpenCode chat uses the configured proxy, not native provider keys
- **Rule:** OpenCode ignores `MODEL_PROVIDER_*`. Do not remap `MODEL_PROVIDER_API_KEY` to `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY`. Chat uses only `MODEL_FAST_NAME` / `MODEL_MEDIUM_NAME` / `MODEL_HIGH_NAME` (default **fast**) through the app's OpenAI-compatible model proxy (`workspace-chat-model-proxy.ts`). Pin one `opencode-ai` version everywhere: today `1.19.6` in `WORKSPACE_CHAT_OPENCODE_CLI`, `apps/backend/Dockerfile`, `scripts/chat-sandbox/Dockerfile` and the root devDependency `opencode-ai` (the checks and CI run that one; `chat-runtime.test.ts` compares it with the constant). When TanStack tools exist, the adapter overwrites `OPENCODE_CONFIG_CONTENT` — ship config as `opencode.json` plus `OPENCODE_CONFIG` via `createSecrets`. Model ids containing `gpt-5` still post `/v1/chat/completions` and require `chat.completion.chunk` SSE. Sandbox providers are in [ADR-048](decisions/ADR-048-native-postgres-sandbox-ownership.md); unsandboxed is never chosen automatically.
- **Category:** convention
- **Date:** 2026-08-22
- **Source:** OpenCode chatStream 500 (H1: Claude fallback + empty Anthropic credentials)

### Workspace chat streams first, reuses its sandbox, and stays stock
- **Rule:** Product Workspace chat is TanStack AI end to end (`@tanstack/ai-react` `useChat`, the official `webSocket()` / `toWebSocketStream`, and `chat()`). Use the latest `@tanstack/ai` (caret range, not an exact pin) unless there is a strong reason; helper drift is not one. Keep `@tanstack/ai*` stock: the only accepted patches are the one [ADR-044](decisions/ADR-044-workspace-chat-stock-tanstack.md) lists, the OpenRouter decision-adapter patch of the [ADR-068](decisions/ADR-068-knowledge-retrieval-jev-layers.md) amendment of 2026-11-26, and the OpenAI embedding-adapter patch of its amendment of 2026-11-29, and ServeError, echo or a failed resume are fixed in our wiring. Open the live connection and emit `RUN_STARTED` before GitHub, sandbox or OpenCode work. Persist the user turn and `lastMessageAt` on accept, so SideNav lists the row before `RUN_FINISHED`. Conversation SSR awaits only Workspace identity and stored turns, never files, git, graph or OpenCode; do not raise the 15 s UI proxy limit. Reuse one sandbox and workdir per conversation (`reuse: "thread"`); do not reclone every turn. Many conversations run at once, so do not serialize the host on one OpenCode port or a process-wide mutex. Do not put an example question (such as "what's in this repo?") or a precomputed inventory into the prompt; get latency from a warm sandbox ([workspace-chat-latency](PRDs/workspace-chat-latency.md), [workspace-chat-sandboxes](PRDs/workspace-chat-sandboxes.md)).
- **Category:** convention
- **Date:** 2026-08-24
- **Source:** workspace chat TTFB ~20s; user correction to un-pin and use official WebSockets; user correction (PR-280 ServeError / turn latency; candidates `34215a9a726b6c6d`, `6591dda6936d90c4`); user correction (workspace-chat latency)

### Workspace owners: native git, OpenWorkflow and TanStack AI own their parts; do not add a second chat engine, write runner or file explorer
- **Rule:** Native git owns repository, revision, branch, diff and worktree. OpenWorkflow owns durable jobs: each typed write is a native workflow with explicit steps, retries, waits and resume, and `workspace_write_jobs` only stores bound command and result metadata ([ADR-047](decisions/ADR-047-native-durable-write-workflows.md)). Stock TanStack AI owns chat, persistence, the stream lifecycle and the OpenCode sandbox ([ADR-044](decisions/ADR-044-workspace-chat-stock-tanstack.md), [ADR-048](decisions/ADR-048-native-postgres-sandbox-ownership.md)). Pierre (`@pierre/trees`, `@pierre/diffs`) owns the Files tree and diff and editor chrome; it is chrome only, and the pane shows the full Workspace repository ([ADR-040](decisions/ADR-040-pierre-files-pane-chrome.md)). ctxpipe code owns organization authorization, Workspace identity, projection activation, credential brokering and publish rules. Do not add a second chat engine, write runner or scheduler, or a homemade file explorer, beside those owners.
- **Category:** convention
- **Date:** 2026-09-11
- **Source:** accepted Workspace recovery foundations (ADR-044, ADR-047, ADR-048); accepted workspace recovery Gate 3 (supersedes the 2026-08-20 generic-runner instruction from issue 10); user product choice (Pierre as Files chrome, 2026-08-19)

### The required story tag is not live GitHub or sandbox proof
- **Rule:** Tagged Storybook `required` plays are the required deterministic UI journey ([ADR-045](decisions/ADR-045-required-recovery-ci.md)). They are not live GitHub App publish proof and not sandbox provider proof ([ADR-048](decisions/ADR-048-native-postgres-sandbox-ownership.md)).
- **Category:** convention
- **Date:** 2026-09-11
- **Source:** Gate 6 leftover after deleting docs/plans recovery ledgers

### Claim evidence source ids must be `extractor:repositoryId:…:targetHash`
- **Rule:** Every extractor's `sourceId` must contain `:${repositoryId}:` and end with `:${targetHash}`. `deriveLogicalSourceKey` only strips a *trailing* hash, so a hash placed mid-string makes every re-ingest append a new evidence row to the same claim; retraction and repository purge select evidence by the `:${repositoryId}:` needle plus a `(^|:)path(:|$)` segment regex, so an id without the repository id can never be retracted or purged. A claim extracted in one repository about another (e.g. context-repo PR mirror → source-repo File) must carry both repository ids and the warehouse file path as segments. Add a render→extract→dedup round-trip test for any new extractor.
- **Category:** convention
- **Date:** 2026-09-16
- **Source:** `github-pr-mirror` branch review; PR extract and `linkLocatedPaths` ids embedded the hash mid-string and omitted repository ids (`logicalSourceKey.ts`, `ingestionRetraction.ts`)

### A re-index at an unchanged tip is a partial ingest with an empty diff, so nothing is ever retracted
- **Rule:** `repository-ingestion` passes `fromHash = lastIngestedHash` to codesearch; when that commit is an ancestor of the target (including the same commit) the run is `partial`, and `retractIngestionForDiffPg` is a no-op without changed paths while the extractors still re-run over the whole repository. Non-deterministic (LLM) extractors then mint new dedup keys next to the old ones and the object count only grows. Treat "re-index" as `fullReingest: true` (no `fromHash`), have dedup touch every re-observed evidence row (`touchEvidenceBulk` bumps `observedAt`), and after a healthy full run sweep this repository's evidence observed before the index child's `indexedAt` (`retractUnobservedRepositoryEvidencePg`). Take the cutoff from an existing durable step result, not a new step: a new "started at" step executes late for runs already in flight when the worker is redeployed and would sweep the run's own evidence. Do not key the sweep on the commit hash: a re-index at an unchanged tip re-observes at the same hash as the stale rows. Never run the sweep on a degraded run (search/SCIP index failed). When judging a graph change, compare object counts across two runs at the same tip: growth means accumulation, not new knowledge.
- **Category:** reliability
- **Date:** 2026-09-17
- **Source:** `apps/codesearch/src/domain/indexing/phases.ts` mode decision; unchanged-tip re-index accumulated LLM naming drift until the full-ingest sweep landed

### Telemetry attribution must come from auth, never from inbound headers
- **Rule:** On public HTTP services, never copy user/org/actor/request attribution from inbound W3C `baggage` (or any client header) onto spans, logs, or jobs — derive it from the authenticated context only. Only private, internal-only services may read attribution from baggage set by our own callers. Span URLs must never include query strings, fragments, or credentials (tokens, device codes, OAuth `state` ride in query strings), and outgoing-fetch instrumentation should only create child spans under an existing server/job span.
- **Category:** convention
- **Date:** 2026-09-25
- **Source:** PR-343 Opus review of the attribution step (live baggage spoof and reset-token leak into ClickHouse)

### Telemetry export never sits on the request or job path
- **Rule:** Sending logs, spans, or metrics to the collector must not change app behaviour. Exporters buffer and send in the background (evlog `createDrainPipeline`, the OTel batch span processor, a periodic metric reader); a request or job never awaits a network call to the collector. A relay that forwards telemetry has a short upstream timeout. A slow or unreachable collector costs dropped telemetry, never response latency or errors. Flush explicitly only on shutdown or before a script exits.
- **Category:** convention
- **Date:** 2026-09-30
- **Source:** user, after a Railway edge routing incident made the backend's awaited OTLP log drain add 5–15 s to production responses

### The UI is reached through the backend proxy, which rewrites Host
- **Rule:** Browsers load the app from the backend origin; the backend proxies SPA and `/.otel` routes to `UI_PROXY_URL`, so inside `apps/ui` server handlers `request.url`/`Host` is the internal UI host, not the public origin. Any origin, CSRF, redirect, or absolute-URL logic in `apps/ui` must derive the public origin from the forwarded host/proto the backend proxy sets (or from the backend's configured public URL), and must be tested with a proxied request (internal Host + public Origin), not only with Origin == Host.
- **Category:** convention
- **Date:** 2026-09-25
- **Source:** PR-343 `/.otel` same-origin check rejected every browser telemetry post on pr-343 (403) after deploy

### Every runtime import must be a direct `dependency` of its app
- **Rule:** An app's production image installs only its own `dependencies`, so a package imported from non-test code must be listed there, not in `devDependencies` and not only reachable as another package's transitive dependency. pnpm hoisting makes the import resolve locally and in Vitest, so the break shows up only when the built image starts (`Cannot find module …`). When a change adds an import from a new package, add it to that app's `dependencies` in the same commit.
- **Category:** convention
- **Date:** 2026-09-26
- **Source:** PR-343 backend image failed "Verify connector asset contracts" after `otel.ts` imported `@opentelemetry/resources`, which was only a devDependency

### Connector provider reads scale with the data, and full imports resume at the unfinished page
- **Rule:** Source-connector provider calls scale linearly with the amount of data: one request per page of entities or per webhook entity, with related fields batched into that request. They do not scale with the number of relations on each entity (one request per comment, author or parent). A setup catalogue is one query; extra requests are only later pages of that query. A scoped-mirror initial sync checkpoints one OpenWorkflow step per provider page: the step name is the scope id and the page index, and the stored result is the cursor and the rendered text files. Git gets one commit after those pages, so a crash refetches only the page that was not stored. Follow [source-connectors](../../.agents/skills/source-connectors/SKILL.md) steps 6 and 7 when you design or change an integration.
- **Category:** convention
- **Date:** 2026-09-28
- **Source:** user, after Linear relation getters issued one request per comment, user, and team during a large import; user, after a Linear initial sync held the whole mirror in one step and a crash refetched the workspace

### Production rollout of a config value, env var or ops change goes through CD; never give the owner manual steps or commands to run
- **Rule:** Do not hand the owner runbook steps, scripts to run, or "after merge" to-dos. Provisioning and one-time cleanups go into the CD workflow, and leftovers from a migration are deleted as part of the work. Hosted production settings live in the factory repository (`machines/hosted`, ADR-061, ADR-070): change them there in the same work, and let its deploy apply them. The only acceptable owner action is supplying a secret the agent cannot write, stated once with the exact name and location.
- **Category:** convention
- **Date:** 2026-09-26
- **Source:** Repository owner after PR-343 ("I want CD to do these things... you are here to serve me"); amended 2026-12-01 (CTX-1853, team lead: hosted settings live in the factory repository; the retired Railway part removed)

### CI from commit to green stays under 10 minutes
- **Rule:** The soft target for the whole CI, from a push to a green result, is under 10 minutes. When a change adds tests or a job, keep the critical path under that target: run independent suites as parallel jobs, shard long suites, cache tool builds and Docker layers, and do not wait on real time in tests (a short test lease or fake timers). Measure the job and step times before and after.
- **Category:** convention
- **Date:** 2026-10-07
- **Source:** repository owner, after PR 280 CI took 45 minutes (ticket 18)

### New test files cannot spy on owned code
- **Rule:** CI (`scripts/ci/check-test-policy.mjs`, in the lint job) treats each new test file as proof. A proof must not call `vi.mock`, `vi.doMock` or `vi.spyOn` on code of this repository, and that includes a spy on a request logger. `vi.spyOn` is permitted only on `Date`, `Math`, `globalThis` and `console`. Under the backend Vitest setup, the context of an evlog `createLogger()` stays empty, so a log event is not a usable end point either. Assert a real result: a database row, a git commit, or an HTTP call that msw records. Before you push a new test, run `git fetch origin 7dfa6b93a5baedc3eb2c86dd1056662e89cace00 --no-tags && node scripts/ci/check-test-policy.mjs`.
- **Category:** testing
- **Date:** 2026-10-13
- **Source:** PR 280 Slack webhook fix (#415): a log spy in a new integration test made the PR 280 CI fail

### Ingestion performance: memory first, then wall time, then cost
- **Rule:** When ingestion performance goals conflict, rank them: (1) peak memory and no out-of-memory failure, (2) wall time, (3) model cost. Fix with code and committed config only; do not add bigger instances or more workers. When the data shows that only infrastructure can remove a bottleneck, write that down as a recommendation with its cost. Measure a change with the ingestion validator and `graphQualityReport --compare`, and accept no quality regression.
- **Category:** product
- **Date:** 2026-10-10
- **Source:** team lead decision for the PR 280 ingestion performance work; it applies to ingestion v2 (ADR-052) too


### Do not use git stash in parallel worktrees
- **Rule:** All linked worktrees of this repository share one git stash stack. When several agents or people work in parallel worktrees, do not use `git stash` or `git stash pop`. A pop can apply the work of another worktree, and the result is a conflict on the wrong branch. Use a temporary WIP commit. If a stash entry is necessary, apply it by its commit hash (`git stash apply <sha>`), never by its position.
- **Category:** tooling
- **Date:** 2026-10-15
- **Source:** PR 280 parallel agent work: a stash pop applied the work of one agent to the branch of another agent


### CI secrets use plain names in GitHub environments
- **Rule:** A CI secret keeps its plain name (for example `MODEL_PROVIDER_API_KEY`). Never add a prefix such as `PREVIEW_`. The GitHub environment decides which value a job reads. `workbench` is for checks, evals, proofs and live contracts that call outside services; it holds only spend-capped or test-scoped keys. `workbench-main` holds such keys for jobs that run only from main, and only `main` reaches it. `Production` is the production deploy. Do not add a new environment without a stated need. `scripts/ci/check-secret-jobs.mjs` enforces the rules.
- **Category:** tooling
- **Date:** 2026-10-18
- **Source:** CTO decision for the PR preview secrets work; `workbench-main`: CTO decision of 2026-11-23 for CTX-1540

### Linear has five statuses; "Waiting for human" means that a person must act, with a "Needs:" line
- **Rule:** Team CTX uses five statuses: `Backlog`, `Todo`, `In Progress`, `Waiting for human` and `Done`. An agent moves a ticket to `Waiting for human` only when a person must act before the work can continue, with a last comment that starts with the line `Needs: <the action>` and a link. `.ai/agents/issue-tracker.md` (Status) says when to use each status. A ticket with no agent and no open PR that waits for an event outside the work (for example a date) goes to `Todo`, with a comment that says when to pick it up.
- **Category:** workflow
- **Date:** 2026-10-18
- **Source:** CTO decision that changed the Linear workflow; the `Needs:` line and `Backlog` for a blocked ticket: CTO, 2026-12-10 (CTX-2055)

### Product descriptions follow the marketing positioning
- **Rule:** Public text that describes the product (the README, docs introductions, launch text) uses the positioning of the marketing site. The source is `lib/positioning.ts` in the marketing site repository: the category, the problem, the steps, and the shipped and coming lists. Do not describe a coming item as shipped (for example, agents that record what they learn). Keep US English in this repository, although the marketing copy uses Australian English.
- **Category:** docs
- **Date:** 2026-10-19
- **Source:** CTO correction during the README update for PR 280

### A critic fix must not give up a requirement the owner chose
- **Rule:** Sometimes a fix for a review finding would give up a requirement that the owner chose, for example continuous deployment, speed, or a simple workflow. Do not make that trade alone. Find a fix that keeps the requirement. If no such fix exists, state the trade-off and ask the owner. Code with no caller is not such a requirement: remove it (see "Remove code that has no caller, also when a brief names it"). Example: a broad token that starts any workflow was first "fixed" with a cron job for deploys. The fix that kept continuous deployment was an ECR push event. It starts the workflow through an EventBridge API destination, and AWS holds the token as a guard.
- **Category:** workflow
- **Date:** 2026-11-10
- **Source:** CTO correction during the ADR-061 review rounds

### The shared `ctxpipe_app` role on the host Postgres
- **Rule:** Do not change the password or the attributes of `ctxpipe_app` on the shared host Postgres (port 5433). The role belongs to the whole server, not to one database, and each worktree and each agent logs in with `ctxpipe_app:ctxpipe`. When migrate runs with a new `DATABASE_APP_PASSWORD`, it changes that password. Do not run it against this server. A rehearsal or a test that needs its own app role uses its own containers, its own role, or its own server.
- **Category:** testing
- **Date:** 2026-11-11
- **Source:** team lead correction, after a cutover rehearsal (CTX-1217) reset the password and stopped the checks of other agents for one minute

### Database URLs on Aurora: no `sslrootcert`, trust through the image
- **Rule:** In the hosted stack on Aurora (the Pulumi project `machines/hosted` of the factory repo) and in the cutover tools, give migrate, the backend and the worker a database URL with `?sslmode=verify-full` and no `sslrootcert`. The OpenWorkflow driver (the `postgres` package) sends each URL parameter that it does not know to the server, and Aurora refuses `sslrootcert`. The process trusts the RDS CA through `NODE_EXTRA_CA_CERTS`, which the backend and worker images set to the absolute path `/app/apps/backend/certs/rds-global-bundle.pem`. Only libpq tools (`pg_dump`, `pg_restore`, as in `copyDatabase`) need `sslrootcert`, set to that path. The self-host construct `@ctxpipe/aws-cdk` builds its own URLs and does not follow this rule.
- **Category:** infrastructure
- **Date:** 2026-11-11
- **Source:** the sandbox rehearsals 1 and 2 of the cutover (CTX-1217) on Aurora PostgreSQL 17

### Query plans under row-level security: check them as `ctxpipe_app`
- **Rule:** Under row-level security, Postgres does not use an index for an operator that is not leakproof, such as `tsvector @@ tsquery` (GIN) or the jsonb and array operators. On a table whose policy applies to the role, the condition becomes a filter on every row of the org. This holds even when the query only joins such a table. The owner and a superuser skip the policy, so their plans hide the problem. Check a query plan as `ctxpipe_app` (`SET LOCAL ROLE ctxpipe_app`), never as the owner or a superuser, and give a plan test the same role. When a non-leakproof condition must use its index, read the table through a view with the policy's own condition (`orgCondition` in `apps/backend/src/db/schema/org-rls.ts`) and `WITH CASCADED CHECK OPTION` ([ADR-042](decisions/ADR-042-postgres-rls-app-role.md), revision 2026-11-18). The view reads the table as its owner, to whom the policy does not apply. Put the indexed match in a `MATERIALIZED` CTE that reads only the view, and join the tables that have policies after it. Statistics are per table, not per org, so a term that is common in other orgs makes a btree index on the org look cheaper, and the match is again row by row. Give the CTE no condition that a btree index can serve: index the org and the Workspace with the match (btree_gin, each as `<column> COLLATE "C"`, which no btree index holds). Scan the index once for each Workspace, with its id a constant: the planner may leave a joined id to a filter, and then the scan reads the matches of the whole org. On Aurora, only a superuser can mark a function leakproof, so that is not a fix.
- **Category:** database
- **Date:** 2026-11-18
- **Source:** CTX-1380: the knowledge search read every chunk of its scope as `ctxpipe_app` and took 59.7 s in production; then the plan test failed in CI when other orgs held the terms; team lead request

### Vector search plans: force the HNSW index for a large scope, and measure cold
- **Rule:** Postgres does not count the reads of a TOASTed value in the cost of a plan. A `vector(2000)` is about 8 KB, and Postgres stores it out of line. So for a large filtered scope, the planner prefers an exact scan. That scan reads every vector of the scope, from storage when the cache is cold. With 12,000 chunks in scope, it read about 15 times more than the HNSW walk. Above the crossover, run the HNSW candidates as their own statement. Before it, set `enable_seqscan`, `enable_sort` and `enable_incremental_sort` off for the transaction (`set_config(..., true)`). After it, set them on again, so that only that statement is forced. The crossover depends on the share of the scope in the index, because a filtered walk reads the vectors of other orgs: measure it. Measure plans cold, as `ctxpipe_app`. Evict the buffers first (`pg_buffercache_evict`, Postgres 17): a warm plan hides the reads.
- **Rule:** Build a large index with `CREATE INDEX CONCURRENTLY`, so that no write waits for the build. Drizzle runs every pending migration in one transaction, and a concurrent build cannot run in a transaction. So the migration is a no-op `SELECT 1` with a comment that says why, and drizzle-kit's snapshot holds the index. Add a step to `runMigrations` that builds the index after the migrations, on a connection of its own, and drops an index that it replaces with `DROP INDEX CONCURRENTLY`. Make the step idempotent, so that it builds an invalid index again.
- **Category:** database
- **Date:** 2026-11-19
- **Source:** CTX-1380: a cold knowledge search took 43 s in production after the full-text fix; team lead request

### Ingest has no count limits; a byte or time limit keeps what fits and records the rest
- **Rule:** Do not limit an ingest step by a count of items (files, roots, importers, pages of a skill). A count limit cuts the real content of a large repository, often with no record, or makes the run plan nothing. Protect against a hostile repository with a byte or a time limit. That limit keeps the items that fit, in a stable order, and records each item that it cut (a `skipped` entry, a refused root with a log, or the next page of a cursor). When you remove a count limit from a path, add a byte limit there if no other byte limit bounds it. Examples: `fitResult` in `apps/backend/ingest-skills/discover-roots/scripts/roots-lib.mjs` and `packRootsWithin` in `apps/backend/src/domain/ingestion/ingestion-plan.ts`.
- **Category:** ingestion
- **Date:** 2026-11-22
- **Source:** CTO decision on the 300-file and 20-importer limits, which the lead applied to the root limits in CTX-1510 (PR #994)

### Do not reject a push or a write for Workspace content (case-only paths, bad files); fix the projection and the readers instead
- **Rule:** ctxpipe does not control every write to a Workspace repository. People and outside agents can commit to it directly, and ctxpipe is not in that loop. The state of ctxpipe is a projection of the git tree. So do not fix a content problem (for example, two paths that differ only in case) with a check on the ctxpipe write paths alone. Make the projection and the readers give a correct result for any tree that git can hold. A repair is optional: it is a normal commit, which the projection reads like any other commit. ctxpipe's own writes can still use one canonical form, but no rule depends on that.
- **Category:** architecture
- **Date:** 2026-11-26
- **Source:** CTO review of the case-duplicate pattern for the GitHub mirror cleanup (CTX-1691, CTX-1693)

### Model calls go through TanStack AI's provider-neutral activities
- **Rule:** Model calls go through TanStack AI's provider-neutral activities (chat, embed, decide) with a provider adapter; do not write a client for one provider's endpoint. Then an operator can change the provider with a setting, and our logic around a call (a hedge, a time limit, spans, cost) stays in one place. When an adapter cannot send a field that we need (for example the OpenRouter ZDR block), patch the adapter with a pnpm patch. Do not write a client of our own around it. Examples: `decideNoul` (decide), and the plane's text embeddings and image reading (`apps/backend/src/retrieval/services/planeModels.ts`: embed and chat, CTX-1733). When an adapter has an option that does not fit a call (for example a streamed answer), a small subclass of the adapter sets it, with a why-comment. The one exception is the visual critic: it keeps its own Jev client, because `decide()` has no Box question ([ADR-063](decisions/ADR-063-visual-critic-decides-with-jev.md), amendment 2026-11-26). Do not propose the Vercel AI SDK (`@ai-sdk/*`). OpenCode stays on v1 until `@tanstack/ai-opencode` supports v2.
- **Category:** architecture
- **Date:** 2026-11-26, amended 2026-11-27
- **Source:** CTO review 2026-11-26 of the plane's hand-made Jev client (CTX-1721); CTO decision 2026-11-27 on one AI stack

### Agents read outside systems themselves
- **Rule:** When a task needs a value from an outside system (DNS records, zone ids, account settings, logs), do not ask a person for it. Read it through a read-only MCP server or a read-only credential. If no such access exists, add it: the person creates the token one time. Do not ask again for each value.
- **Category:** tooling
- **Date:** 2026-11-11
- **Source:** CTO correction, after an agent asked for two Cloudflare zone ids

### A plan for a new system starts with the architecture
- **Rule:** When a ticket asks for a plan for a new system, write the architecture first: the components, the processes, and the open decisions, each with a recommendation. Record the decisions as ADRs. Write a delivery plan in phases only after that. Read the Linear documents of the ticket first: the concept is often there, not in the description. Prefer the simple design.
- **Category:** workflow
- **Date:** 2026-11-18
- **Source:** CTO correction on CTX-996, when a delivery plan came before the architecture

### Fix a tooling defect; do not record it in memory
- **Rule:** When our own tooling (the factory CLI, the harness config, a script) does not work correctly, start a fix: an issue and a PR. Do not record the defect in memory, and do not ask a person to work around it. Memory is for rules that stay true.
- **Category:** tooling
- **Date:** 2026-11-12
- **Source:** CTO correction, when an agent recorded a critic login defect as a memory

### Make the target design work; no fallback to the old provider
- **Rule:** When a part of the target design of a migration fails (for example SES on AWS with an unverified domain or a sandboxed account), make that part work: DNS records, verification, requests to AWS. Test inside the target design (for example a recipient on the verified domain while SES is in the sandbox). Do not build a fallback through the old provider. Ask the CTO before any workaround through the old platform.
- **Category:** architecture
- **Date:** 2026-11-15
- **Source:** CTO correction during the AWS cutover; a fallback to the old email provider had to be reverted

### Keep the old platform monitored until the cutover ends
- **Rule:** During a move to a new platform, keep the health alerts of the old platform on until the final go decision of the cutover. Put "the workers of the old platform process jobs" in the readiness check. Before you compare load with a baseline period, make sure that the system was healthy in that period.
- **Category:** operations
- **Date:** 2026-11-15
- **Source:** AWS migration: the telemetry of the old platform went off one day early, its worker stopped, and no background job ran for about 23 hours

### Stop only your own processes on a shared agent host
- **Rule:** Many agents run the same command lines on one agent host. Never stop a process by a pattern (`pkill -f`, `killall`). Stop your own background task by its task id, or `kill` a pid that you started or that `pgrep` finds under your own worktree path.
- **Category:** tooling
- **Date:** 2026-12-01
- **Source:** a `pkill -f "factory check …"` of one agent stopped the checks of three other agents

### A PR names the ticket that it completes, never the epic
- **Rule:** When a PR merges, the Linear GitHub integration closes each issue that its title, branch name, or a closing keyword names. When an epic closes, all its sub-issues close too. Name only the sub-issue that the PR completes, never the epic. When a ticket takes more than one PR, write "(part of CTX-n)" in the earlier titles; only the last PR names the id alone. After a merge, look at the states of the sub-issues of the epic.
- **Category:** workflow
- **Date:** 2026-11-07, amended 2026-12-01
- **Source:** a merged PR with an epic id in its title closed the epic and its 23 sub-issues; a "(CTX-n loop 1)" title closed its ticket at the first of several PRs

### Do not use the word "golden" in names
- **Rule:** Do not name a test, a story, an image, or a script "golden". Use plain names: "baseline" for a committed screenshot, "required stories" for a fixed set of stories.
- **Category:** naming
- **Date:** 2026-11-06
- **Source:** CTO: the word is unclear

### No scheduled upkeep jobs on the agent host
- **Rule:** Do not keep a tool up to date with a cron or launchd job on the agent host. The tool checks its own state when it starts (cached, fail-open). For example, the factory CLI compares its commit with `main` and updates itself.
- **Category:** tooling
- **Date:** 2026-11-18
- **Source:** CTO rejected a launchd job that built the factory CLI again every 10 minutes

### Our own code is not a constraint
- **Rule:** When a fix looks complex because "the factory accepts only X" or "the check needs the git diff or live data", first question that premise: it is usually a choice in our own code. Prefer local work through `factory check`, cache keys from file hashes, and committed data tables to live inputs. Before you brief a builder, list each constraint and mark the ones that we own.
- **Category:** architecture
- **Date:** 2026-11-16
- **Source:** CTO review of a poll-and-run-again design for preview images, and of a cost check with a cache key from the git diff

### Public repository and private factory
- **Rule:** A fork of this public repository must be able to validate a change and run the critics alone. Code that decides an answer is public: checks, runners, critic prompts and rubrics, and the facts about a check. Code that only makes the answer faster, cheaper, or enforced is in the private factory repository: selection, the result store, verdict reuse, spend limits, the gate, telemetry, and evals with their data. The factory calls the public entry point through a thin hook, so no logic exists two times. Some gate code is public today (`scripts/checks/plan.mjs`, `gate.mjs`, `shard.mjs`); a move of it is a separate decision.
- **Category:** architecture
- **Date:** 2026-11-06, refined 2026-11-15
- **Source:** CTO decision for the visual review epic

### AWS test fakes replay answers from a real stack
- **Rule:** An AWS API fake in a test (msw handlers for CloudFormation, ECS, SES, SSM, and others) gives answers that were recorded from a real deployed stack. Write a fixture by hand only for a failure state that a healthy stack cannot show, and mark it as such. When no stack exists, deploy one in the sandbox account for a short time to record the answers. Remove account ids, IP addresses and secrets from the recordings.
- **Category:** testing
- **Date:** 2026-12-01
- **Source:** CTO decision on CTX-1818: "verify with actual stack and not some agent assumption"

### Jobs run on the agent host through the factory CLI, not in CI
- **Rule:** Build a job such as an eval, a sweep, or a labeling run into the `factory` CLI (`factory eval <name>`), and run it on the agent host. Do not add a workflow (a schedule or `workflow_dispatch`) that runs it in CI: CI almost always only reuses stored results. A check runs for each change, is selected, and is cached. An eval runs on purpose, with no selection and no cache, and never in CI. An eval that must run regularly becomes a check.
- **Category:** tooling
- **Date:** 2026-11-15
- **Source:** CTO rejected a sweep mode in a CI workflow: "we never rely on CI to run the jobs"

### Run again only the newest deploy
- **Rule:** A deploy run deploys the images of its own commit (`IMAGE_TAG` is `github.sha`). When you run an older deploy run again, production goes back to that commit. To deploy again, run the newest deploy run of `main` again, or start the workflow on `main`. Never write the id of an older run into instructions.
- **Category:** operations
- **Date:** 2026-11-14
- **Source:** a script that ran an old deploy run again almost rolled production back

### Ingestion fixes cover all orgs
- **Rule:** Do not tune ingestion (skills, limits, validator rules, gates) for only the org that you watch. Before you act on a finding or a fix, check it against the data of each org with ingestion v2 activity (the internal test org too) and against public fixture repositories. Group each telemetry query that motivates a change by org, and report the split. Prefer limits and rules from percentiles across orgs. Prove a change with a clean ingestion of more than one org and of a fixture repository.
- **Category:** ingestion
- **Date:** 2026-10-30
- **Source:** team lead warning while following the re-ingestion of one org: the repository shapes of one org are not the general case

### A paging loop over an outside API stops on a repeated or null cursor and has a page cap that counts cached reads; a retry loop retries only on a "try later" exit code; a detached loop records its pid and stops at hand-over
- **Rule:** A loop in a tool or an eval that reads the pages of a list from an outside API (for example the OrgBench pulls of GitLab or GitHub) ends when the API says that no next page exists, or when a page has no items and no cursor. A cursor that this list sent before (the first page has none, so a null cursor after the first page is a repeat), or more pages than a fixed cap, stops the list with an error that names it. The cap stops the list with an error and cuts no content silently. A connector import of the product keeps the byte or time limit of the rule "Ingest has no count limits". It counts each page read, also a page read from a local cache: a cache makes a loop free of requests, so a request budget does not stop it. A wrapper that runs a job again (a shell loop, a cron job, a retry step) runs it again only after the one exit code that means "try later" (for example 75, budget used or rate limited), with a fixed maximum of runs, and stops after any other code, also 137 (killed) and 124 (time limit). Give each step a wall-clock limit (`timeout`); on macOS `ulimit -v` does not work. When an agent starts a loop that continues without it (in a session of its own: see the rule "A process that must outlive the agent session runs in its own session"), it writes the pid, the log path and the stop command into its hand-over notes, and stops the loop when its work ends or when it hands over.
- **Category:** tooling
- **Date:** 2026-12-05
- **Source:** CTX-1912: the OrgBench GitLab pull looped on cached pages of one merge request (an empty page with a null cursor, then the first page again), grew to about 390 GB, and macOS killed it; the hourly loop started it again for 15 hours after its ticket closed. Lead request to record the rule.

### Whoever merges the last PR of an issue closes the issue
- **Rule:** Whoever merges the last PR of a Linear issue, a builder or a lead that merges for a builder, moves the issue to `Done` in the same step. Do not wait for the Linear GitHub integration. A PR that is only "part of CTX-n" leaves the issue open only when work remains; the merger then writes on the issue what remains.
- **Category:** workflow
- **Date:** 2026-12-09
- **Source:** CTO, flow review of 2026-12-09: merged work stayed In Progress in Linear (CTX-2043)

### After a code owner approves, merge main into the branch only for a conflict or a red gate, and request the review again when a push dismisses it
- **Rule:** For a PR that needs a code owner's approval (`.github/CODEOWNERS`): after the approval, merge `main` into the branch only for a real conflict or a red gate. When a push dismisses the approval, request the review again in the same step and say so on the issue. When the gate is green and only the approval is missing, move the issue to `Waiting for human` with a comment that starts with the line `Needs: approve <repo> #<PR>` and the link.
- **Category:** workflow
- **Date:** 2026-12-09
- **Source:** CTO, flow review of 2026-12-09: a PR's approval was dismissed by merges of `main` and it waited 2.5 days (CTX-2043)

### The dependency autoupdater must work; do not hold back a dependency without a real, current problem
- **Rule:** The dependency autoupdater (the weekly Renovate batch of the factory) must work: each run must merge its update or show why it stopped. Do not hold a dependency back from the autoupdater. A hold is a version cap, an exact version that the autoupdater cannot move, or a Renovate rule that skips or delays a dependency. Keep a hold only for an actual problem that exists now. Write that problem and the condition that ends the hold next to the hold. When the problem is gone, remove the hold. A hold that has no current problem is a defect: fix it, do not keep it. The lockfile, a commit SHA and an image digest are not holds. An exact version that the autoupdater moves is not a hold. Examples are the `opencode-ai` version and the `=<version>` crate pins of `packages/scip-tsrs`. The 7-day release-age wait of `pnpm-workspace.yaml` (CTX-1538) is a supply-chain control, not a hold. Keep all of them.
- **Category:** tooling
- **Date:** 2026-12-06
- **Source:** CTO decision after a weekly batch stopped silently and a stale hold kept pnpm 12 back: "autoupdater must work, and all dependencies should be unpinned unless there's some actual problem"

### A process that must outlive the agent session runs in its own session: setsid or a double fork, not `nohup … &`
- **Rule:** A process that an agent starts and that must continue after the agent session ends (an hourly loop, a long run, a local server that the loop reads) runs in a session of its own: `setsid`, or a double fork with `setsid()` where the host has no `setsid` command (macOS). `nohup … &` is not enough: the process stays in the process group of the agent's shell, and the end of the session kills that group. `nohup` only ignores SIGHUP, and a killed `sh` runs no EXIT trap, so the process dies with no log line and leaves its pid file. The process writes its pid file, and a log line at each start and each exit, also an exit on a signal. A watch of the agent is no proof that the process runs: the watch dies with the session too.
- **Category:** tooling
- **Date:** 2026-12-11
- **Source:** CTX-1912: on 2026-12-08, the end of an agent session killed the OrgBench gold replay loop and its local store twin, both started with `nohup … &`, with no log line; the restart with a double fork and `setsid()` ran to the end. Lead request to record the rule for each bench agent.

### Never use HTML comments as markers or a machine protocol
- **Rule:** Do not put `<!-- ... -->` markers or tags in a file that people read or edit, or in agent output, to find, fence or signal something for a program. Use a structure that people can see and edit: a heading or an exact line that the program owns, a file of its own, or structured data (JSON, YAML, TOML). People read Markdown as plain text, so they see the comment. A person or a tool can change or remove a comment, and then the program breaks with no visible sign.
- **Category:** convention
- **Date:** 2026-12-12
- **Source:** CTO, 2026-12-12: markers such as `<!-- ctxpipe-memory: repo -->` are ugly and fragile; "We don't want to ever use comments like this" (CTX-1849)

### Remove code that has no caller, also when a brief names it; do not escalate a finding about it
- **Rule:** Code that no caller uses is not needed. Remove it, also when a brief names it. When a review finding asks you to remove code that has no caller, remove it. Do not escalate the finding to the CTO. Code with no caller is not a requirement of the owner, so the lesson "A critic fix must not give up a requirement the owner chose" does not apply to it.
- **Category:** workflow
- **Date:** 2026-12-12
- **Source:** CTX-2075: the probe of the OrgBench arm `tools-rovo` read a second answer shape that only its brief named. The dispute "the brief requires both shapes" escalated, and the CTO decided: "if we don't call it we don't need it." The lead added: "going forward: code with no caller is removed even if a brief names it; do not escalate those."

### Release notes and self-host docs never present OpenRouter as the default or recommended model provider; describe the model settings of each provider in neutral words
- **Rule:** This rule applies to a changeset, the release notes, and each self-hosting docs page. Do not call OpenRouter the default, the recommended, or the usual model provider. Do not use it as the example provider ("for example Jev on OpenRouter"). Hosted ctxpipe uses OpenRouter. A self-hoster picks the provider and the model: Amazon Bedrock, an OpenAI-compatible endpoint, Gemini for the decision model, or OpenRouter. Describe each one in the same neutral words. Some true facts apply only to OpenRouter, for example a rule for a `baseUrl` on `openrouter.ai`, the zero data retention routing, or `MODEL_PROVIDER_ALLOWLIST`. For such a fact, name OpenRouter plainly as the condition ("when the `baseUrl` is on OpenRouter, …"), not as a default or a suggestion. The code follows the same rule ([CTX-2079](https://linear.app/ctxpipe/issue/CTX-2079)): no self-host model setting points at OpenRouter by default. `MODEL_PROVIDER` has no default, `openai-like` has no default URL, and the OpenRouter tier models and Jev apply only when the model settings choose OpenRouter.
- **Category:** docs
- **Date:** 2026-12-11
- **Source:** CTO, review of the 4.0.0 release notes of `@ctxpipe/aws-cdk` (CTX-1747): the highlights said "By default, this model is Jev on OpenRouter". Amended 2026-12-21 (CTX-2079, CTO: no self-host default points at OpenRouter).
