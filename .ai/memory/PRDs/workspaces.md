# Git-backed Workspaces

Status: accepted (2026-10-02). Consolidates the wayfinder decisions in [`.ai/scratchpad/git-backed-projects/`](https://github.com/ctxpipe-ai/ctxpipe/tree/b79b865fba1b2c41acea41ffba1231f145a5c522/.ai/scratchpad/git-backed-projects/map.md) (history) with the 2026-10-01 release decisions. Items marked *(ticket NN)* are decided but still being implemented on PR 280; see [`.ai/scratchpad/pr-280-release/`](https://github.com/ctxpipe-ai/ctxpipe/tree/b79b865fba1b2c41acea41ffba1231f145a5c522/.ai/scratchpad/pr-280-release/board.md).

## Product

ctxpipe is a job engine over **Workspaces**. An organization's portable knowledge lives in git; ctxpipe keeps it current (jobs) and makes it searchable (projection). Turn ctxpipe off and the knowledge stays in the repository.

- A **Workspace** (`ws_`) has exactly one **workspace repository** (knowledge + connector mirrors) and zero or more **linked repositories** (code to search). Many per organization. Creating a Workspace *is* linking its workspace repository; there is no draft.
- Any git URL can be a workspace repository; GitHub has the first-class select / create (`github.com/new`) flow. A URL is the workspace repository of at most one Workspace per organization; other Workspaces may link it for search.
- Display name comes from `AGENTS.md` front matter (`name`), defaulting to the repository name. The URL slug is DB-only, unique per organization.

## Knowledge in git

- Files are canonical. A Markdown file is a knowledge unit; its path is its identity (rename = new identity). Layout: `knowledge/<area>/<unit>.md` on an empty tree, otherwise follow the existing tree. Linked repositories are declared as `repositories/<name>.md` (`git` required, `branch` optional). Connector mirrors live under `linear/`, `notion/`, `slack/`, `confluence/`, `pagerduty/`, `github/`.
- Two graph layers: relative Markdown links (`LINKS_TO`) and optional `claims:` front matter (`to`, `predicate`, `confidence`, `valid_from`, `valid_to`, `source`). Optional `kind` front matter carries the graph ontology (ADR-033).
- Confidence is a per-signal maximum in the file; recall decays each signal inside `[valid_from, valid_to)` and damped-combines (`α = 0.25`). Missing `valid_from` is the introducing commit's time.

## Projection (hydrate)

- **Hydrate** reads one immutable revision (`WorkspaceRevision`: workspace, generation, remote, default branch, SHA) and rebuilds the **projection**: Postgres knowledge units and codesearch (Zoekt + SCIP). Then it queues the `knowledge-projection` run, which writes the knowledge plane in ClickHouse (documents, chunks, relations, embeddings; [ADR-067](../decisions/ADR-067-knowledge-projection-applies-git-diff.md)). It never writes git and never calls an extraction model.
- Activation is one compare-and-set on generation + URL + SHA; the previous projection keeps serving until the new one is active. Malformed files are skipped. Derived stores (graph, embeddings, search) report their own freshness and retry independently.
- Search and chat read only the active projection and the Workspace's linked set. Indexes are per Workspace.

## Jobs (writes to the workspace repository)

- Every write to the default branch is a typed OpenWorkflow job (bootstrap, migration export, extraction, connector mirror, claims upgrade, rename rewrite, `valid_from` persist, semantic merge, folder map, link/unlink, file edit). One job → at most one commit, with a model-written subject (template fallback).
- Jobs run deterministic transforms on captured git data. Only the broker push step holds a write credential; it pushes fast-forward only and never force-pushes the default branch. A non-fast-forward is rebased and, on overlap, merged by an isolated semantic-merge step.
- Writes are GitHub-only in v1. If ctxpipe cannot push, the Workspace is **read-only**: hydrate, search and chat continue; jobs for that repository pause and resume when access returns.
- Connectors fetch provider content, then hand it to a typed mirror job that commits it. Merged GitHub pull requests of a repository are mirrored into every Workspace that links it. Provider config (`<connector>/config.yaml`) changes go through PRs.

## Workspace chat

- Stock TanStack AI: `useChat` ↔ WebSocket ↔ `chat()` with `withPersistence` + `withSandbox` + `opencodeText`. Transcripts are Postgres (TanStack persistence), not git. Models: only the configured fast/medium/high tiers through the app's model proxy (default fast).
- One sandbox per conversation. **The conversation's durable state is its git session branch**: the agent makes semantic commits and pushes `ctxpipe/chat/<conversation>/<n>` through a broker tool when a task is done or when the user asks (the system prompt recommends committing when a task is done); nothing is pushed automatically per turn *(ticket 02)*. Sandboxes are disposable; a lost sandbox is recreated from the branch, and committed work is pushed before a sandbox is deleted 29 days after its last use. While a sandbox lives, a moved default branch is merged in place before the next turn *(ticket 01, option D)*.
- Publishing is **Commit+Push** (commits Files edits, pushes the branch), **Create PR** (keeps the commits) and **Show PR** *(ticket 02)*. After the PR is merged, the conversation continues on `…/<n+1>`; a closed PR keeps its branch. Chat never pushes the default branch.
- Sandboxes get read credentials and per-run model/git capabilities only; no GitHub write credential, App key, or provider key enters a sandbox. Tool calls follow `acceptEdits` plus a fast-model judge after hard denies.
- Retrieval tools (knowledge, graph, codesearch) run on the backend against the active projection.
- The public MCP has eight read-only tools (`list_workspaces`, `search_knowledge`, `search_code`, `find_symbol`, `read_file`, `list_files`, `follow_links`, `file_history`) that call the same domain functions as chat. They run no chat turn. `ctx_advisor` is removed ([ADR-051](../decisions/ADR-051-mcp-read-surface.md)).

## Sandboxes

- **Hosted:** one isolated ECS task (Nitro) for each conversation or ingest shard ([ADR-082](../decisions/ADR-082-agent-sandboxes-in-nitro-isolated-sandboxes.md)). A new sandbox starts from git: the Workspace commit, then the conversation's session branch ([ADR-048](../decisions/ADR-048-native-postgres-sandbox-ownership.md), amendments 2026-11-10 and 2026-11-12). Vercel Sandbox ran hosted chat until CTX-1220, and Amazon Bedrock AgentCore until CTX-2094.
- **Self-host on Docker Compose:** stock TanStack `dockerSandbox` on a DinD sidecar. See [ADR-049](../decisions/ADR-049-self-host-chat-sandbox-stock-docker.md). Containers and snapshot images are cleaned up so the host never fills its disk *(ticket 03)*.
- **Self-host on AWS CDK:** a Nitro isolated ECS task for each conversation or ingest shard. See [ADR-082](../decisions/ADR-082-agent-sandboxes-in-nitro-isolated-sandboxes.md) decision 14.
- **Isolation on Docker Compose** is what stock TanStack sandbox policy supports (`commands`, `capabilities.fileWrite/network`, `default`), with no custom quotas or patched providers *(ticket 01)*. Agent Vault is the egress proxy ([ADR-049](../decisions/ADR-049-self-host-chat-sandbox-stock-docker.md)).
- **Hosted lifecycle:** after 5 minutes idle, the sweep pushes the committed work and deletes the sandbox; files that are not committed do not stay. The next message starts a new sandbox from git. Each organization runs at most 50 sandboxes at once. Runs nobody is watching (MCP, Slack, write jobs) stop their sandbox as soon as they finish. The network is closed: the agent reaches GitHub, the model proxy and its tool bridge only. No credential is in the sandbox: Agent Vault adds each credential on the way out ([ADR-048](../decisions/ADR-048-native-postgres-sandbox-ownership.md), [ADR-049](../decisions/ADR-049-self-host-chat-sandbox-stock-docker.md)).
- **Unsandboxed** runs only when explicitly locked (`SANDBOX_PROVIDER=unsandboxed`); it is never a default or a recommendation.

## UI

- Navigation: Home, Search (palette), Connectors, then Workspace rows (last 5 conversations each). No org-wide Chat, Repositories, or Knowledge graph pages.
- `/$orgSlug/ws/$workspaceSlug` composes; the first message creates the conversation at `/$orgSlug/ws/$workspaceSlug/$conversationId`. Right pane tabs: Files (Pierre tree/diff/editor), Graph (this Workspace's projection), Settings (name, slug, repository, linked repositories with index health).
- Add Workspace is a **+** next to the Workspaces label in the sidebar, plus the zero-Workspace gate (decided 2026-10-02, replacing the org-settings entry). It has two steps: choose the workspace repository (this creates the Workspace), then add code repositories and tools with the Settings **Sources** section (2026-10-12).
- Onboarding has no dedicated Workspace slide: after GitHub connects, **Create workspace** ends onboarding at Add Workspace; otherwise an organization with no Workspace reaches the zero-Workspace gate when onboarding finishes (2026-10-04; onboarding is being redesigned separately).

## Out of scope for this release

- MCP write tools (a later slice of [ADR-051](../decisions/ADR-051-mcp-read-surface.md)).
- First-class non-GitHub write support (other hosts are read-only Workspaces).
- Operator control of sandbox egress allowlists.
