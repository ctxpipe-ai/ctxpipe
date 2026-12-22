## Where agent instructions live

This file holds repo-wide rules. In an app or package, also read that folder's `AGENTS.md` if it exists.

- **apps/backend**: [apps/backend/AGENTS.md](apps/backend/AGENTS.md) — API, OpenAPI, MCP, Drizzle, TypeScript, etc. **[Source-connectors skill](.agents/skills/source-connectors/)** when designing, building, or reviewing a source connector (Linear, Notion, Slack, git-native mirror/capture, `connections.config`, self-host), when provider requests can multiply per related record, or when a full import must resume after a crash.
- **apps/otel-collector**: laptop OTLP debug sink for `pnpm dev:infra` (stdout only). Hosted ingest: factory `machines/observability` ([USING.md](ops/observability/USING.md)).
- **apps/codesearch**: [apps/codesearch/AGENTS.md](apps/codesearch/AGENTS.md) — Zoekt/SCIP orchestration, read-only DB, OpenAPI + Zod, and the manual Kubernetes ingest memory gate.
- **apps/ui**: [apps/ui/AGENTS.md](apps/ui/AGENTS.md) — TanStack Start frontend, React Aria, Tailwind, Storybook, Vitest; **[React skill](.agents/skills/react/)** when building or editing components; **[product-ui skill](.agents/skills/product-ui/)** and [DESIGN.md](apps/ui/DESIGN.md) when building or restyling product screens.
- **apps/docs**: [apps/docs/AGENTS.md](apps/docs/AGENTS.md) — Fumadocs documentation site (Next.js 15, Shiki, forced-dark, deploys to docs.ctxpipe.ai).
- **packages/orgbench**: OrgBench, the public benchmark (Python runner, TypeScript judge); it imports no `apps/backend` source. Read [RUNNER.md](packages/orgbench/RUNNER.md). Its backend parts are in `apps/backend/evals/bench/`.
- **packages/scip-tsrs**, **packages/scip-diff**, **packages/checkout-sandbox**: each has an `AGENTS.md`.
- **examples/**: runnable consumer examples for ctxpipe packages (manual e2e tests against real infra). See [examples/README.md](examples/README.md).
- **ops/observability**: [USING.md](ops/observability/USING.md) and `cost-telemetry`. The stack runs on AWS (factory `machines/observability`).
- **plugins/ctxpipe**: Claude plugin for the hosted product MCP. See [ADR-026](.ai/memory/decisions/ADR-026-claude-plugin-mcp-distribution.md).

**Agent harness layout:** Shared agent content lives in `AGENTS.md` and `.agents/` (`.agents/skills/`, `.agents/hooks/`). `.claude/`, `.codex/`, `.cursor/`, and `opencode.json` are thin adapters that point at it. Put a new skill or hook in `.agents/`. Keep this file under 24 KiB, because Codex reads only the first 32 KiB of all `AGENTS.md` files together. CI runs [`scripts/ci/check-agent-harness.mjs`](scripts/ci/check-agent-harness.mjs) to check the sizes, MCP parity, and skill symlinks. See [ADR-055](.ai/memory/decisions/ADR-055-harness-agnostic-agent-setup.md).

**MCP (project-scoped):** Each harness has its own config file. Keep the server lists the same: [`.mcp.json`](.mcp.json) (Claude Code), [`.codex/config.toml`](.codex/config.toml) (Codex), and [`.cursor/mcp.json`](.cursor/mcp.json) (Cursor, dormant). [`opencode.json`](opencode.json) (OpenCode) has only `ctxpipe`. There are two kinds of servers:

1. **Product MCP (`ctxpipe`)** — the hosted, customer-facing ctxpipe tools for the live org. Do **not** point it at localhost.
2. **Agent tooling MCPs** — helpers for work on this repo. They are not the backend’s in-process Hono `/mcp` product server.

Claude Code and Codex read keys from environment variables. Only `ctxpipe` can fall back to OAuth. The auth for each server, and the purpose of each server, are in [`.ai/agents/mcp-servers.md`](.ai/agents/mcp-servers.md). `codex mcp list` shows the auth state.

**Not wired** (intentionally): local Postgres MCP, GitHub MCP, codesearch MCP, Notion MCP, ClickHouse `mcp-clickhouse` (query through `hyperdx`). The Linear MCP is not in the project config either, but the issue tracker needs it: add the Linear MCP (`linear-server`) to your own agent host.

**Ops debugging / logs (preference order):** Follow [`.agents/skills/observability/SKILL.md`](.agents/skills/observability/SKILL.md) and [ops/observability/USING.md](ops/observability/USING.md).

1. **HyperDX MCP** (`hyperdx`) — logs, traces with prompt text, metrics. Filter `DeploymentEnvironment` (`production`, `pr-N`, `observability`, `local-<name>`).
2. **AWS reads, audit role** — CloudWatch, ECS, RDS, EC2, AgentCore ([setup](ops/observability/USING.md#agent-hosts)).

For Storybook conventions and tools, read [.agents/skills/storybook/SKILL.md](.agents/skills/storybook/SKILL.md) with [apps/ui/AGENTS.md](apps/ui/AGENTS.md).

**Dev servers:** on your own machine, follow the host dev runbook under [Local development](#local-development). On a headless or remote VM (any harness, Claude Code on the web), do **not** use `pnpm dev` (portless needs HTTPS on port 443 and a local CA); follow [`.ai/agents/remote-environments.md`](.ai/agents/remote-environments.md).

**Feedback that should become a long-term instruction**: use the `capture-lesson` skill. A rule for the whole repository goes to `.ai/memory/lessons-learned.md`, with a heading that states the rule. A rule for one app or package goes to a doc in that folder that its `AGENTS.md` links: each session loads every `AGENTS.md` on its path, and Codex reads only 32 KiB of them.

## Language

Write retained text in ASD-STE100 Simplified Technical English (Issue 9). You already know that standard. Follow it. Do not copy the licensed dictionary into this repo.

Use US English spelling in every text you write. Write `organization`, not `organisation`.

In text, write the product name as "ctxpipe". Use "ctx|" only in the logo.

Retained text uses the full standard. This includes markdown, a code comment, a commit message, pull request text, a changeset, docs, and other kept text. User-facing UI copy is the exception: it follows ASD-STE100 at about 80% strength.

The standard does not apply to a reply to a person. Write a reply in short, plain sentences, and explain a term the first time that you use it.

When you edit a file, write each new sentence to the standard. Change an old sentence only when you edit it for another reason. Keep code, an identifier, a command, and a type as they are. Keep a quote as it is. Keep text that must match a screen, a specification, or an error string.

## Agent skills

**The agent host runs the checks; CI only verifies.** The CTO, 2026-12-22: "the CI role is solely to verify this has happened and should be 100% cache hit". Do not move a check or a critic to CI, and do not push before `factory check` passes. When CI runs a check again that passed on the host, find the cause and fix it, unless [ADR-062](.ai/memory/decisions/ADR-062-checks-run-before-merge-not-on-main.md) or [ADR-064](.ai/memory/decisions/ADR-064-base-revision-decides-the-merge-gate.md) makes CI run it on purpose (for example a canary, a full run, or the nightly audit).

After you complete the requested code changes, commit them. Then run `factory check --input <ticket or brief file>`. Fix what it reports, commit, and run it again until it passes. Then push and open or update a PR against `main`. Merge it when the merge gate passes. Analysis-only work needs no commit. Proving a fix uses the [tdd](.agents/skills/tdd/SKILL.md) skill; _proof_ is a real collaborator ([mocking.md](.agents/skills/tdd/mocking.md)).

**Waiting** (for `factory check`, CI, a deploy, or a child agent): run the command in the background and wait for its completion notification, or use Monitor. For a pull request, a Paseo agent can use `subscribe_change_request`. Keep each wait in a Bash call under 5 minutes: no foreground `sleep` and no polling loop that runs longer. Say this in the brief of each agent that you start ([builder brief](.ai/agents/builder-brief.md)).

### Sub-agent models

The orchestrator app (Paseo) or the harness's own sub-agent tool starts each agent. Always set the model and the effort explicitly. Use the harness's own name for each model and its effort setting. The token total is the limit. The number of agents in parallel is not the limit. Use Opus 5.5 for all builds, fixes and diagnoses. The only exceptions are the row for the `local` profile and the Haiku row for status checks and triage. Use a second model family (Codex GPT) only for reviews. Then the review findings come from different blind spots. When the Codex plan has no tokens left, use the Claude fallback in the same row.

The review rows are what `critics.json` runs. `factory check` starts the reviewers and unites the findings of the reviewers of a critic. Do not start them by hand as sub-agents.

| Work | Model and effort | Fallback |
| --- | --- | --- |
| Build of a ticket, or mechanical review fix | Opus 5.5; effort from the estimated complexity (low, medium, high) | — |
| Small fix that has acceptance tests in the brief, on a host where `list_profiles` shows `local` | The local model through the `local` profile; read its notes. Review its diff before you accept it | Opus 5.5, low |
| Review fix that needs a security design | Opus 5.5, medium | — |
| First review round, Standards axis | Opus 5.5, high | — |
| First review round, Spec axis | Opus, medium, **and** Codex GPT-6.3-Astra, medium | Opus, high |
| First review round, Simplicity axis | Codex GPT-6.3-Astra, high, **and** Opus 5.5, medium | Opus, high |
| Security-sensitive diff (auth, sandboxes, egress, tokens, org isolation) | Opus, high, **and** Codex GPT-6.3-Astra, high | Opus, high only |
| Follow-up review round (check that the listed findings are fixed and the fix adds no new problem) | Standards: Sonnet, medium. Spec and Simplicity: Codex GPT-6-Luna, medium | Sonnet, medium |
| Re-review of a security fix | Opus, high | — |
| Status checks, file search, log triage | Haiku, low | — |

Start most agents fresh, with a short brief that holds only the relevant context: the branch, the findings to fix or check, and the files. A Codex agent shares no history, so give it the same brief file. Reviewers do not see each other's findings. Do not resume a long-context builder for a list of fixes. Resume a builder only for a question that needs its context.

### Issue tracker

Linear, team CTX, project ctxpipe, through the `linear-server` MCP tools. Tickets are issues (an epic with sub-issues for a large effort); plans and specs are Linear documents linked from the epic. Write each issue id as a link. Move a ticket to `Waiting for human` only when a person must act, with a last comment that starts with `Needs: <the action>` and a link. See [`.ai/agents/issue-tracker.md`](.ai/agents/issue-tracker.md).

### Triage labels

The Linear `Triage` state, the `Agent` label group (`needs-info`, `ready-for-agent`, `ready-for-human`), and the `Canceled` state. See [`.ai/agents/triage-labels.md`](.ai/agents/triage-labels.md).

### Domain docs

Single-context via `.ai/memory/` (product context, glossary, ADRs). See [`.ai/agents/domain.md`](.ai/agents/domain.md).

### Public docs

Customer-facing documentation lives in [`apps/docs/content/docs/`](apps/docs/content/docs/). Put plans, tickets, ledgers, reviews, and logs in Linear (see Issue tracker), and durable knowledge in [`.ai/memory/`](.ai/memory/). Never write them under root `docs/`.

### Preview environments

**preview-env:** critical-flow run against local dev, an AWS PR preview, or AWS before cutover from a fresh registration: the full browser + MCP catalogue or one area (onboarding, auth, org-home, workspaces, hydrate, graph, chat, files-publish, connectors, mcp, resilience). Never production. [`.agents/skills/preview-env/`](.agents/skills/preview-env/)

### GitHub environments

- `Preview`: retired with the Railway project ([CTX-1220](https://linear.app/ctxpipe/issue/CTX-1220)). No job uses it.
- `pr-preview`: only the Deployments of the AWS PR preview. No secret, and no job runs in it.
- `workbench`: checks, evals, proofs and live contracts that call outside services; spend-capped or test-scoped keys. `workbench-main`: the same, only from `main`.
- `Production`: the production deploy.
- Each environment holds its own value of each credential. `Production` and `Preview` never share a token, key, or secret. When you add or rotate a secret, make one value for each environment that needs it. `OBSERVABILITY_OTLP_HEADERS` too: `Production` holds the `telemetry` Access token, and it is never a repository secret.
- A new check that needs a paid or outside service uses `workbench`. Do not add another environment without a stated need. `scripts/ci/check-secret-jobs.mjs` enforces this.

### Adversarial review

Every adversarial review of a diff is three axes — **Standards**, **Spec**, and **Simplicity** — and Security when triggered. `factory check` runs these critics ([`code-review`](.agents/skills/code-review/SKILL.md)) and stores verdicts for the merge gate. Do not start review sub-agents or run `/code-review` by hand, and never review spec-only. Simplicity names the job, the thinnest machine, and leftover machinery; spec-match is not a defense ([`simplicity-audit`](.agents/skills/simplicity-audit/SKILL.md)).

Fix or dispute each finding. A hold ends when a later review no longer raises the finding (Security too). Ask [the CTO](.ai/agents/working-with-the-cto.md) only on an escalated finding you do not fix: a CTO dismissal goes to `## Decisions`; an accepted Security risk: `factory risk propose`. Never open a PR or edit a ticket, AGENTS.md, ADR or skill to avoid a finding. The CTO changes rules.

## Architecture decisions & ADRs

- ADRs live in `.ai/memory/decisions/` as `ADR-NNN-title-slug.md`. Start from [`decisions/index.md`](.ai/memory/decisions/index.md).
- Before a structural change (an app, a package, tooling, or a cross-cutting pattern), read the related ADRs.
- For a new architectural decision, use the `capture-adr` skill and update `decisions/index.md`.
- ADRs are the source of truth for high-level decisions. If the code and an ADR disagree, update the ADR first, then the code.
- **Connectors data model**: each integration (GitHub, Confluence/Forge, Slack, Linear, Notion) is a row in **`connections`** (`con_*`, typed by provider); see [ADR-018](.ai/memory/decisions/ADR-018-unified-connections-table.md), [ADR-022](.ai/memory/decisions/ADR-022-linear-connector-git-native-mirror.md) (Linear), [ADR-023](.ai/memory/decisions/ADR-023-notion-connector-git-native-mirror.md) (Notion), and [ADR-025](.ai/memory/decisions/ADR-025-slack-connector-git-native-mirror.md) (Slack). Prefer **`connectionId`** or repo-scoped resolution; an org can have more than one install.

## Local development

One [docker-compose.yml](docker-compose.yml) uses profiles ([ADR-015](.ai/memory/decisions/ADR-015-docker-compose-profiles-and-small-scale-deploy.md)). `pnpm dev:infra` starts the `infra` profile (Postgres, ClickHouse, OTEL, Agent Vault). `pnpm start` starts the `deploy` profile (production images). Details on Compose, migrations, the docs site, and container deploy: [`.ai/agents/local-development.md`](.ai/agents/local-development.md).

### Agent runbook — host dev (run from repo root)

Run `pnpm` from the repo root, not inside `apps/*`.

1. `pnpm install`
2. `apps/backend/.env.local`: copy from [apps/backend/.env.example](apps/backend/.env.example) if missing. Set `AUTH_SECRET` (≥ 32 characters), and `DATABASE_URL` as in the example (Postgres on host port 5433). In a linked git worktree, use the per-worktree database name `ctxpipe_<sanitized_branch>` from [`scripts/worktree-db.sh`](scripts/worktree-db.sh), so that `pnpm dev` and migrate use the same database. A normal clone uses `ctxpipe`.
3. `pnpm dev:infra` — Docker must be running.
4. `pnpm dev` — it starts the portless HTTPS proxy on port 443. macOS and Linux may ask for elevation. It exports `AUTH_BASE_URL`, `UI_PROXY_URL`, `VITE_PUBLIC_API_URL`, and `AUTH_ALLOWED_ORIGINS` from `pnpm exec portless get`. It starts codesearch in Docker ([`scripts/codesearch-docker-dev.sh`](scripts/codesearch-docker-dev.sh)). It sets `CODESEARCH_URL` to `http://127.0.0.1:<random-port>` (server-side only). Turbo then runs backend `migrate`. After that, Turbo runs backend and UI on the host.
5. Browse and test at `https://app.ctxpipe.localhost`. Do not use `ui.ctxpipe` or raw localhost ports. A linked worktree gets a branch subdomain ([portless](https://portless.sh/)). Trust the dev CA once with `pnpm trust`.

**Migrations only**: `pnpm db:migrate`. In a linked worktree, the script creates the per-worktree database and needs `psql`. In a normal checkout, the script loads `.env.local` and rewrites the user for migrate only. Keep `ctxpipe_app` in the runtime `.env.local`. Details: [`local-development.md`](.ai/agents/local-development.md#migrations-only).

## Parallel worktrees and coding agents

Use one shared Postgres on the host (port 5433) and one database per linked worktree. CI uses its own database (`ctxpipe`). See [ADR-014](.ai/memory/decisions/ADR-014-parallel-worktree-local-development.md).

1. **Port conflicts**: copy [docker-compose.env.example](docker-compose.env.example) to `.env` at the repo root, and set a fresh `CTXPIPE_*` block if ports clash. Postgres can stay on 5433 if only one Compose stack runs.
2. **URLs**: use the portless URLs from `pnpm exec portless get app.ctxpipe`, not raw localhost guesses.
3. **Agent files**: `.agents/` is the real directory. `.claude/skills` and `.cursor/skills` are symlinks to `.agents/skills`. [`.cursor/worktrees.json`](.cursor/worktrees.json) is for Cursor only (`pnpm install` and `pnpm db:migrate`).
4. **Secrets**: copy `apps/backend/.env.local` from your primary checkout or from [`.env.example`](apps/backend/.env.example). No script does this.

### Git branches (agents)

- **Stay on the current branch** for follow-up work on its topic.
- One PR has one topic. Start a new topic on a branch of its own from `main`.
- **GitHub identity**: Paseo agents on the Mac Studio push as `ctxpipe-factory[bot]`, `.github/workflows` changes included; agents use no other login.

## Customer privacy

This repository is public. **Never** put the name, slug, email, username, id (`org_*`, `user_*`, `repo_*`, `con_*`, …), repository name, or any other identifier of a user or organization into anything others can see: code, tests, fixtures, comments, commit messages, branch names, PR titles and descriptions, PR/issue comments, changesets, docs, ADRs, or `.ai/memory/`. This applies even when production logs or traces name them. Do not reveal which customer motivated a change either: keep their product or repository names out of branch names, PR titles and descriptions, commit messages, changesets, and code comments, and describe the case generically ("a large pnpm monorepo", "the affected org"). Tests may use public upstream projects as fixtures; otherwise use made-up names and ids. Before pushing or publishing, search the diff, commit messages, and PR text for identifiers you saw while debugging. GitHub keeps edited PR description revisions, so a leak needs its revision deleted, not just edited out.

## Code style

- **Avoid pulling to globals**: Do not extract config or one-off values to module/global scope unless they are reused in more than one place. Inline them where they are used.
- **Environment variables**: Use only for values that differ by **environment** or that **operators/customers must set** (secrets, base URLs, infra limits). Do not use env for **feature toggles** or **internal logic**; keep those in code or committed config. See [.ai/memory/lessons-learned.md](.ai/memory/lessons-learned.md). **Agents:** add or document a **new** environment variable only when the task requires it; prefer committed code.
- **Backend logging**: In `apps/backend`, use **evlog** (`getLogger()` or `log` from `src/observability/logger.ts`) — not `console.*`. See [apps/backend/AGENTS.md](apps/backend/AGENTS.md) (Logging).
- **Formatting**: run `pnpm format` before a commit. CI runs `pnpm format:check`.
- **Versions**: write a range in package.json; the lockfile pins.
- **Unused code**: CI runs **`pnpm knip`** ([knip.json](knip.json)). It fails on an unused file, export, or dependency. Delete the unused code. When you add a file that a tool starts by path (a script, a Dockerfile `CMD`, a CI step), add it to `entry` in `knip.json`.

## Testing

During a red-green loop, you may run the one test file that you work on. Do not run a full suite. Do not start a review or test sub-agent. `factory check` runs the checks that the change can break and the review critics, and CI reuses its passes and verdicts. See the [factory-check skill](.agents/skills/factory-check/SKILL.md), with the fallback when `factory` is not installed.

Test through the module's public interface with its real collaborators. Fake the **environment**, not our own modules:

- **HTTP** (codesearch, GitHub, Railway, OTLP, model providers): `msw` — `setupServer` from `msw/node`, handlers beside the test. In `apps/ui`, `apps/backend`, and `apps/codesearch`.
- **Postgres**: a real database. Name the file `*.integration.test.ts`, fail it without a database (`if (!process.env.DATABASE_URL) throw …` in `beforeAll` — CI's test policy rejects new `skip`/`skipIf`), call `initDb`, and suffix ids per run — pattern: `apps/backend/src/models/sandbox-git-tokens.integration.test.ts`. `pnpm dev:infra` + `pnpm db:migrate` provides the database.
- **Config**: `vi.stubEnv` (modules read `parseEnv(process.env)`), or pass the value in.
- **Time**: `vi.useFakeTimers()`. **Telemetry**: the SDK's `InMemorySpanExporter` / `InMemoryLogRecordExporter` / `InMemoryMetricExporter`.

`vi.mock` of a repo module (`./…`, `../…`) is the last resort, for an import-time side effect you cannot configure; name that side effect in a one-line comment on the call. A file that needs more than two module mocks is testing the wrong seam — move the test to a seam where msw or the test database applies. Details: [tdd `mocking.md`](.agents/skills/tdd/mocking.md).

## Package releases

- Changes that should ship in **`@ctxpipe/aws-cdk`** must include a new `.changeset/*.md` file created with `pnpm changeset` (patch/minor/major + short summary).
- Every PR carries a changeset; an internal change gets an empty one. A non-empty one starts its summary with `feature: `, `improvement: ` or `fix: ` and then its area in bold (`fix: **MCP:** …`), or with `release: ` for the announcement of a release ([ADR-020](.ai/memory/decisions/ADR-020-changeset-ci-guard-policy.md), items 5 and 7).
- Releases use [Changesets](https://github.com/changesets/changesets): merge to `main` opens a **version packages** PR via `.github/workflows/deploy.yaml`; merging that PR publishes to npm.
- The `@ctxpipe/aws-cdk` build stamps the image tag into `lib/pinned-service-image-tag.js` with `packages/aws-cdk/scripts/stamp-image-tag.mjs` (`IMAGE_TAG`, `GITHUB_SHA`, the `main` SHA, then `latest`).
- Keep package changes buildable with `pnpm turbo build --filter @ctxpipe/aws-cdk`.

## Local memory (ctxpipe)

Before a non-trivial task, list the rules of this repository with
`grep '^### ' .ai/memory/lessons-learned.md`, and read each rule whose heading fits the task.
Read `.agents/rules/ai-memory.md` before you look up a fact in `.ai/memory`, and before you capture,
promote, or dismiss a memory candidate. It holds the memory instructions.
When the person states a lasting rule of this repository, write it in that turn with its capture skill. It is a normal change and goes through the usual review. Do not write a personal rule in this way.
