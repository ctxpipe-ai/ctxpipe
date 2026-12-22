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

The rules of one component are in a doc of that component:

| Component | Doc |
| --- | --- |
| Postgres, row-level security, migrations | [apps/backend/docs/database.md](../../apps/backend/docs/database.md) |
| Ingestion and indexing | [apps/backend/docs/ingestion.md](../../apps/backend/docs/ingestion.md) |
| Connectors, Slack, Atlassian, GitHub App | [apps/backend/docs/connectors.md](../../apps/backend/docs/connectors.md) and the [source-connectors skill](../../.agents/skills/source-connectors/SKILL.md) |
| Routes, auth, agent tools, model tiers | [apps/backend/docs/api-and-auth.md](../../apps/backend/docs/api-and-auth.md) |
| Workspace chat | [apps/backend/docs/workspace-chat.md](../../apps/backend/docs/workspace-chat.md) |
| UI | [apps/ui/docs/conventions.md](../../apps/ui/docs/conventions.md) |
| `@ctxpipe/aws-cdk` | [packages/aws-cdk/MAINTAINING.md](../../packages/aws-cdk/MAINTAINING.md) |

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

### Put tests and stories next to the code they test under src/, no top-level test folders
- **Rule:** Tests and stories are next to the code they test, under `src/`; there is no top-level `src/stories` or generic `src/test`. In `apps/ui`, use Vitest and Testing Library for logic and component tests, and Storybook for visual checks and exploration.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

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

### Every runtime import must be a direct `dependency` of its app
- **Rule:** An app's production image installs only its own `dependencies`, so a package imported from non-test code must be listed there, not in `devDependencies` and not only reachable as another package's transitive dependency. pnpm hoisting makes the import resolve locally and in Vitest, so the break shows up only when the built image starts (`Cannot find module …`). When a change adds an import from a new package, add it to that app's `dependencies` in the same commit.
- **Category:** convention
- **Date:** 2026-09-26
- **Source:** PR-343 backend image failed "Verify connector asset contracts" after `otel.ts` imported `@opentelemetry/resources`, which was only a devDependency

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

### A paging loop over an outside API stops on a repeated or null cursor and has a page cap that counts cached reads; a retry loop retries only on a "try later" exit code; a detached loop records its pid and stops at hand-over
- **Rule:** A loop in a tool or an eval that reads the pages of a list from an outside API (for example the OrgBench pulls of GitLab or GitHub) ends when the API says that no next page exists, or when a page has no items and no cursor. A cursor that this list sent before (the first page has none, so a null cursor after the first page is a repeat), or more pages than a fixed cap, stops the list with an error that names it. The cap stops the list with an error and cuts no content silently. A connector import of the product keeps the byte or time limit of the rule "Ingest has no count limits" ([ingestion.md](../../apps/backend/docs/ingestion.md)). It counts each page read, also a page read from a local cache: a cache makes a loop free of requests, so a request budget does not stop it. A wrapper that runs a job again (a shell loop, a cron job, a retry step) runs it again only after the one exit code that means "try later" (for example 75, budget used or rate limited), with a fixed maximum of runs, and stops after any other code, also 137 (killed) and 124 (time limit). Give each step a wall-clock limit (`timeout`); on macOS `ulimit -v` does not work. When an agent starts a loop that continues without it (in a session of its own: see the rule "A process that must outlive the agent session runs in its own session"), it writes the pid, the log path and the stop command into its hand-over notes, and stops the loop when its work ends or when it hands over.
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
