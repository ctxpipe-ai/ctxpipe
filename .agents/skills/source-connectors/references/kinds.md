# Connector kinds (worked examples)

Read from skill step 1 before picking an anchor. Existing connectors below are **anchors**, not retrofit targets.

## Native git — GitHub

GitHub is an ingest source **and** today’s rich write adapter (config PRs, `commitFiles`). Installation + encrypted App credentials live on `connections.config`. Repositories are product rows (`repositories.github_connection_id`), not connector scope yaml. Per-connection webhook: `POST /api/v1/webhook/github/:connectionId`.

An optional **pull-request scoped mirror** (ADR-031) binds a context repository on the same GitHub connection (`connections.config.prMirror`) and writes `github/config.yaml` plus `github/pulls/…` Markdown. That is a scoped-mirror job on the GitHub row, not a second connection type. Linear still treats GitHub PRs as references only. Connector warehouse prefixes are never instruction-extracted; hydrate reads each connector's Markdown into knowledge units (`domain/workspaces/mirror-units.ts`), and cross-tool references resolve through `domain/codeIngestion/referenceResolver.ts` (ADR-032, ADR-033).

The doctrine is git. GitLab (ADR-085) is a read-only native git source: a pasted access token on the connection, and each repository is a plain git source (`sources/git/…`). `plainGitReadCredential` gives the token to each reader. ctxpipe does not write to GitLab. The same connection has a scoped mirror of merged merge requests, issues and epics on Workspace sources (`sources/gitlab/<name>.md`, files under `gitlab/`): one GraphQL page holds the items with their comments, and a webhook event reads one item. Bitbucket (ADR-095) has the same form: `plain-git-hosts.ts` holds each host with a connector. Its mirror (`sources/bitbucket/<name>.md`) has a small hourly request limit, so the sync counts its requests for each connection, reads the changed paths from git, and goes on in a later run.

## Scoped mirror — Linear, Notion, PagerDuty

Operator (or hosted ctxpipe) owns one OAuth app for Linear/Notion. PagerDuty follows the Confluence split: hosted may use `PAGERDUTY_CLIENT_ID` / `PAGERDUTY_CLIENT_SECRET`; self-host saves the app on the `connections` row and resolves **row, then env**. Linear/Notion stay env-app until a later PR. Atlassian sources use ADR-019 per-org credentials on the Forge connection. User authorises a workspace. Wizard selects scope + context repo; backend opens a PR containing `<slug>/config.yaml`. Draft = yaml on the PR branch; live = yaml on the target branch after merge. `connections.config` stores binding + `setupPhase` + pending PR URL — not the scope list.

Linear: teams/projects/documents/initiatives + descendants under `linear/` as flat `…/<slug>--<id>.md` files. GitHub PRs/commits stay reference-only. File uploads and explicit embedded media follow [the shared asset contract](assets.md); link-only attachment records remain links.

Notion: pages as Markdown; databases as `index.md` + `table.csv` + `rows/<row>/index.md` ([connector rules](../../../../apps/backend/docs/connectors.md): Notion database mirror contract). Incremental sync remirrors the affected top-level scoped resource.

PagerDuty (ADR-034): selected services in `pagerduty/config.yaml`; one Markdown file per in-scope incident. v3 webhook HMAC is verified then bound to the one connection whose stored secret matches.

Buildkite (ADR-057) is the first connector that starts on Workspace sources (ADR-050): scope in a source file `sources/buildkite/<name>.md`, no `<slug>/config.yaml`, no sync repository on the connection. It is the anchor for a new token-auth scoped mirror. Its adapter gives the read of one pipeline to `syncSourceItems` (`domain/workspace-sources/sync-items.ts`), as the Plain and PagerDuty adapters do. A new provider is one entry in `PROVIDER_SCOPES` (`domain/workspace-sources/sources-file.ts`).

Plain (ADR-059) uses Workspace sources (ADR-050): scope in `sources/plain/<name>.md`, with no `<slug>/config.yaml` or sync repository on the connection. This scoped mirror uses a pasted GraphQL API key. ctxpipe checks its permissions at connect and creates a webhook target with a write-only token header. Plain signs with one secret for the whole workspace.

Live updates: signed provider webhook → `*-sync-entity` OpenWorkflow → `commitFiles` to the target branch → ingest. Events during `initial_sync` / non-live are skipped.

## Intent capture — Slack (PR #267 / ADR-025)

High-churn chat is the wrong category for a continuous mirror. Slack as shipped: OAuth → bind context repo; `setupPhase` derived; **no** `slack/config.yaml`; `app_mention` snapshots a thread to `slack/channels/…/thread.md` with copied assets. Keep that intent-capture lifecycle; content-fidelity improvements do not turn Slack into a channel mirror.

New capture connectors still put **config in git via PR**, then commit snapshots to the target branch once live. Complementary: the provider’s own MCP for query-time access is not a ctxpipe ingest path.

## Legacy — Confluence / Forge

Ships with `confluence_spaces` and `confluence_sync_targets`. Maintain that path. New connectors do not add sibling tables. Forge/3LO secrets stay on `connections.config` (ADR-018, ADR-019). Forge Remote `baseUrl` is the **customer** deployment origin.

## When a kind is wrong

- Continuous mirror of a high-churn social stream → capture (with config-in-git), or external MCP, not a full-workspace yaml.
- Live API-only context at query time inside ctxpipe → rejected as the durable path; git-native or a documented external MCP.
- Polling the whole workspace as the primary live path → webhooks + entity sync (or capture).
- Self-host traffic via ctxpipe SaaS (hosted OAuth app, webhook relay, gateway) → rejected.
