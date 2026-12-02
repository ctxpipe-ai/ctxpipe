# Product Context

## Project overview

ctx| is an organization-scoped context platform for engineering teams and AI
agents. It ingests selected Git repositories and Git-backed connector content,
builds search indexes and graph claims, and exposes that context through
git-backed Workspaces (Workspace chat, Files, Graph) and the product MCP
([workspaces PRD](PRDs/workspaces.md)).

The monorepo uses pnpm workspaces, Turbo, Oxlint, and Oxfmt. The repository is licensed
under the MIT License.

## Applications and packages

- **`apps/backend`** — Hono on Bun. Owns the REST API, in-process MCP endpoint,
  Better Auth, Drizzle schema and migrations, Workspace chat, retrieval, and
  OpenWorkflow enqueue paths.
- **Backend worker** — the `apps/backend` OpenWorkflow worker runs durable
  repository indexing, ingestion, deletion, GitHub synchronization, and
  connector workflows.
- **`apps/codesearch`** — Hono on Bun with Zoekt, SCIP, and ast-grep. Provides
  code search, structural and symbol queries, file access, repository checkout,
  and phased indexing APIs. It authenticates backend requests with signed JWTs.
- **`apps/ui`** — TanStack Start, React, Vite, Tailwind CSS v4, React Aria, and
  Geist. Product surfaces include Chat, the knowledge graph, repositories,
  connectors, authentication, and organization settings.
- **`apps/docs`** — Fumadocs on Next.js 15. Documentation routes use the
  `/docs` base path; local docs run separately on port 3003.
- **`ops/observability`** — the query guide and the old Railway stack of the
  internal ClickStack (not a product runtime). The stack runs in the production
  AWS account (factory `machines/observability`, ADR-061 decision 25). The
  collector is `otel.ctxpipe.dev` and HyperDX is `hyperdx.ctxpipe.dev`, both
  behind Cloudflare Access. Langfuse is gone.
- **`apps/otel-collector`** — laptop OTLP debug sink for `pnpm dev:infra` (stdout only). Hosted ingest is the collector on AWS (factory `machines/observability`); see [USING.md](../../ops/observability/USING.md).
- **`apps/forge-ctxpipe-agent`** — Atlassian Forge app for Confluence.
- **`packages/cli`** — the `ctxpipe` CLI, including `npx ctxpipe init` and local
  Markdown memory setup.
- **`packages/aws-cdk`** — AWS self-hosting construct, with a runnable example
  under `examples/aws-cdk-self-host`.

Workspace chat is stock TanStack (`useChat` + persistence + sandbox) against git-backed Workspaces ([ADR-044](decisions/ADR-044-workspace-chat-stock-tanstack.md)). Codesearch is one service: Zoekt lexical search, SCIP graph, ast-grep structural match, and checkout file reads ([ADR-008](decisions/ADR-008-codesearch-zoekt-orchestration.md)).

## Data and tenancy

- PostgreSQL 17 with pgvector stores application, auth, repository, connection,
  conversation, retrieval, and workflow data. All migrations live in
  `apps/backend`.
- ClickHouse holds the knowledge content: the documents, their chunks, and
  their relations ([ADR-066](decisions/ADR-066-knowledge-content-in-clickhouse.md)).
  The knowledge plane reads it for `search_knowledge`, `follow_links`, the chat
  search and graph tools, and the Graph pane. ctxpipe has no graph database.
- Organization DB context uses AsyncLocalStorage with
  `withSystemDbContext(...)` and `withOrgDbContext(orgId, ...)`.
- Repository IDs use the `repo_` prefix; connections use `con_`.
- Codesearch data paths are configurable and include the repository cache plus
  cold and derived hot Zoekt indexes.

## Ingestion and retrieval

- Repository and connector events enqueue durable OpenWorkflow jobs.
- `repository-ingestion` coordinates repository indexing. Its indexing child
  calls codesearch phases for checkout, Zoekt, language detection, SCIP, and
  SCIP merge.
- Knowledge extraction is ingestion v2: sandbox skills that write patches
  ([ADR-052](decisions/ADR-052-ingestion-sandbox-skills-patches.md)). It
  publishes only for a Workspace at format 3 or more. Below format 3 no
  ingestion runs. The old pipeline (ReAct agents and the legacy capture) is
  deleted. Workspace chat runs OpenCode in a sandbox
  ([ADR-044](decisions/ADR-044-workspace-chat-stock-tanstack.md)).
- The backend owns repository readiness and indexing status. Codesearch records
  checkout and indexing-step metadata.
- Retrieval combines code search, repository files, extracted objects and
  claims, graph traversal, and repository instructions.

## MCP and product interfaces

- REST routes are organization-scoped under `/:orgSlug/api/v1`.
- The product MCP is a Streamable HTTP endpoint at `/mcp`. It has seven
  read-only tools (`list_workspaces`, `search_knowledge`, `search_code`,
  `find_symbol`, `read_file`, `list_files`, `follow_links`); `ctx_advisor` is
  removed. Humans default to OAuth: a grant holds a set of organizations that
  the user ticks at consent and edits on Connected apps. Each call reads one
  organization: it names it with the `org` argument, or leaves `org` out
  when the connection has one organization; the `?orgSlug=` URL parameter is
  ignored. Organization-owned API keys (`x-api-key`) are the non-interactive
  twin of that binding: one org per key, no user session, MCP-only. Personal
  user keys remain and read every organization that the user is a member of. See [ADR-051](decisions/ADR-051-mcp-read-surface.md), [ADR-026](decisions/ADR-026-claude-plugin-mcp-distribution.md)
  and [ADR-030](decisions/ADR-030-organization-owned-mcp-api-keys.md).
- Claude Code, Cowork, and Claude Tag install the hosted MCP through the plugin
  at `plugins/ctxpipe` (marketplace `.claude-plugin/marketplace.json`). The
  plugin stays OAuth-only. See
  [ADR-026](decisions/ADR-026-claude-plugin-mcp-distribution.md).
- Repository explorer tools such as search, file, symbol, structural, and graph
  operations are internal agent tools; they are not separate MCP tools.
- The `ctxpipe` CLI writes MCP configuration for supported clients. Repository
  and user installation support varies by client.

## Source connectors

- Connections use the unified `connections` model with GitHub, Confluence
  (`forge`), Linear, Notion, and Slack connection types.
- GitHub repositories are linked to Workspaces and ingested. The
  pull-request mirror (ADR-031) copies merged PR conversation and change
  lists into every Workspace repository that links the repository. Graph extraction locates every
  path-bearing object on a `File` node (ADR-032); pull-request change
  predicates hang off `PullRequest` onto those same files.
- Connector Markdown is parsed into typed nodes by a registry of
  deterministic extractors (`Issue`, `Team`, `Thread`, `PullRequest`) and
  joined through one reference resolver; ADR files become `Decision` nodes and
  CODEOWNERS becomes `Team OWNS`. Predicates are grouped into relation
  families; graph health is measured by join density (ADR-033).
- Linear, Notion, and Confluence mirror approved scope into a bound GitHub
  repository.
- Slack captures an existing thread after an in-thread bot mention and commits
  the snapshot to the bound repository.
- Connector content follows the repository ingestion path after it is written
  to Git.

## Local development

- `pnpm dev:infra` starts the Compose `infra` profile: PostgreSQL, ClickHouse,
  and the OpenTelemetry collector.
- `pnpm dev` runs backend and UI on the host behind portless and starts
  codesearch in Docker. Browse at `https://app.ctxpipe.localhost`.
- Linked worktrees share PostgreSQL but use one database per worktree.
- `pnpm dev:docs` runs the documentation site at `http://localhost:3003`.
- `pnpm start` runs the Compose `deploy` profile: migration, backend, worker,
  UI, and codesearch services.

## Constraints

- Backend, worker, and codesearch use Bun.
- Drizzle uses the beta/v1 API; migrations are generated and owned only by
  `apps/backend`.
- Zod schemas stay collocated with the modules they describe.
- Backend and codesearch use evlog rather than `console.*`.
- Environment variables are reserved for deployment, operator, tenant, or
  secret values.

## Non-goals

- Cloudflare Workers deployment, removed by ADR-007.
- A centralized Zod schema registry.
- Automatic ingestion of unselected developer files or entire SaaS workspaces.

---
*Last updated: 2026-09-14 by Cursor*
