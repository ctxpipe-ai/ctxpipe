# Connector rules

Rules for Slack, Atlassian, Notion, GitHub App and OAuth installs, and for the connector docs. How to design and build a connector: the [source-connectors skill](../../../.agents/skills/source-connectors/SKILL.md).

## Connector OAuth: use the shared parts
- **Rule:** a connector with OAuth uses the modules of `src/services/connectors/oauth/` and copies none of them. `state.ts` signs the state and refuses a state of another provider. `pkce.ts` makes the PKCE pair and its HttpOnly cookie for the path of the redirect URI. `relay.ts` is the page that ends the popup.
- **Callback:** compare the `userId` of the state with the signed-in user, and check again that this user is an admin of the organization of the state.
- **UI:** `useOAuthPopupResult` (`apps/ui/src/features/connectors/hooks/`) listens for the result. Do not send the popup through the UI app.
- **Token refresh:** `refreshConnectionTokens` (`src/models/connection-token-refresh.ts`) calls the provider with no open transaction, and two workers can refresh at the same time. Notion and Slack do not use all these parts yet: Notion still refreshes in a transaction, and Slack has its own state and popup page.

## Read connections.config through the Zod schema of its type, not ad hoc typeof checks
- **Rule:** read through the Zod schema for that `type` (e.g. `forgeConnectionConfigSchema` via `tryParseForgeConnectionConfig` or `parseForgeConnectionConfig`), not ad hoc `typeof`/`trim` on `Record<string, unknown>`. Centralize defaults and normalisation (trim, empty→null) in the schema with `preprocess`/`transform` where needed

## Connector product vs self-host docs
- **Rule:** each scoped-mirror connector (Linear, Notion, Confluence, PagerDuty) has a **hosted product page** at `apps/docs/content/docs/(guide)/connections/source-connectors/<slug>.mdx` and a **self-host operator page** at `apps/docs/content/docs/self-hosting/<slug>.mdx`. The shared setup flow (connect, add to Workspaces, merge the pull request), the sync model (webhooks, the daily full sync, **Sync now**), and the troubleshooting for all tools are on the Connections page (`connections/index.mdx`). Do not repeat them on a connector page. A hosted scoped-mirror page uses these headings in this order, for each one that has content: **What is mirrored**, **Connect <tool>** (only the steps that differ from the shared flow), **Source file**, **Files in the repository**, **Check the setup**, and **Troubleshooting**. A page can add a section that only its tool needs, for example the data-flow diagram and the prerequisites of Confluence, or how PagerDuty updates arrive. GitHub (a git source) and Slack (capture on request) use their own layouts. Add **Troubleshooting** only for problems that are specific to the tool; otherwise end the page with a link to `/docs/connections#troubleshooting`. The hosted page describes user setup. It does not tell how to create the provider OAuth app: that is on the self-host page, which links back to the hosted page. For a new connector, add the slug to `source-connectors/meta.json`, add a row to the connectors table in `connections/index.mdx`, and add a row to the table in `workspaces/settings.mdx#source-file-format` (path and scope keys).
- **Date:** 2026-08-20, changed 2026-10-25 (CTX-1024: the shared content moved to the Connections page)
- **Source:** notion-docs branch; docs pass in PR #492

## Atlassian Forge install intent flow
- **Rule:** use org-scoped `POST /:orgSlug/api/v1/atlassian/installation` to set `forge_installations.status='pending'` + `installed_by_user_id`, enforce one pending per user via partial unique index, resolve webhook first by `cloud_id` then by installer-account join; keep UI status focused on `isLinked`/`isInstalled` and remove linked-site fields

## Atlassian multi-site ambiguity mitigation
- **Rule:** when Marketplace install can target different Confluence clouds under one Atlassian account, prefer explicit in-product/support documentation instructing admins to install on the intended cloud (URL `state` and post-event `accessible-resources` checks are insufficient here)

## Atlassian Confluence config contract
- **Rule:** keep setup prerequisites and scope editing separate in UI, but persist both space scope and sync target through a single backend contract (`GET/POST /:orgSlug/api/v1/connectors/atlassian/config`); enqueue `confluence-sync-content` in OpenWorkflow after save and for Confluence webhooks (incremental mode).

## Notion database mirror contract
- **Rule:** mirror each selected Notion data source as a database folder containing `index.md`, a generated `table.csv` aggregate, and canonical per-row `rows/<row>/index.md` files with row-local `assets/` ([ADR-028](../../../.ai/memory/decisions/ADR-028-git-native-connector-assets.md)). Keep row Markdown as the retrieval-friendly source of page properties, body content, and relative asset links; treat CSV as a human-readable tabular companion.

## Slack Events API bot green-dot is an app-settings toggle
- **Rule:** HTTP Events API bots are grey until **Always Show My Bot as Online** is on in [api.slack.com/apps](https://api.slack.com/apps) → **App Home** / **Bot Users** (Marketplace apps: Live App Settings). Slack then sets `always_active: true`; clients show a green dot even though `presence` stays `away`. `users.setPresence` cannot force a bot online. Socket Mode does **not** restore RTM-style connected=green and is the wrong production delivery path (Marketplace requires HTTP). Leave Socket Mode **off** for ctxpipe (`POST /api/v1/webhook/slack`). The toggle is a liveness lie — same one Claude/Cursor use — not a second event-delivery protocol.
- **Date:** 2026-08-20
- **Source:** user feedback after first successful Slack capture (PR-267); Slack [presence docs](https://docs.slack.dev/apis/web-api/user-presence-and-status) Events API bots section

## Slack Events ACK first; the first status is the worker
- **Rule:** After signature, event-shape and installed-connection checks, return HTTP 200 to Slack before you await OpenWorkflow or Postgres. An awaited enqueue can pass Slack's deadline of about three seconds and cause 499 retries. Enqueue asynchronously, and publish a terminal status when the enqueue fails. **ctx| agent working…** comes from `slack-mention-agent`, not from the webhook, so it takes about 1–3 s, or longer when the worker starts. Do not diagnose that delay as slow Slack Events. For a faster first status, post it from the webhook (the bot token is on that request) and let the job `chat.update` it.
- **Date:** 2026-08-20
- **Source:** slack-connector PR-267 live diagnosis (499 webhook retries and three replacing worker deploys); user feedback after first successful Slack capture (PR-267)

## Proof of a Slack capture
- **Rule:** The Event Subscriptions Request URL is one setting for the whole Slack app, not one per install, so OAuth can succeed against a PR `AUTH_BASE_URL` while `app_mention` still goes to production (or nowhere). To test on a PR environment, point the URL at that environment's `/api/v1/webhook/slack` and mention the bot through autocomplete. `POST /api/v1/webhook/slack` returns 200 for skipped events, a dead worker and a good enqueue, and `GET …/connectors` 200 or `status === installed` only means Postgres has an installed row. A working capture shows all three: a **new** webhook POST after the mention, **ctx| agent working…** in the thread, and a git commit under `slack/`. After a reconnect, no new webhook means the message was not an `app_mention`. `chat.postMessage` swallows `not_in_channel`, so you get silence, not an error.
- **Date:** 2026-08-19
- **Source:** slack-connector live test (PR-267; zero webhook logs on mention); slack-connector PR-267 live debug (no webhook after the rebind)

## Slack channel-top-level mention is not a channel capture
- **Rule:** Capture requires `event.thread_ts` (a mention **inside** an existing thread). A channel-top-level `@bot capture` has no `thread_ts`; do **not** collapse to mention `ts` and snapshot the invocation. The webhook posts a refusal in-thread and does not enqueue `slack-mention-agent`. Mentioning on the channel-visible parent of a thread is the same signal (Slack omits `thread_ts`); tell the user to reply in the thread. Do not treat a success status on a channel-top-level mention as proof of engineering context.
- **Date:** 2026-08-20
- **Source:** user correction after `@ctxpipe-dev capture` in-channel (PR-267); git wrote the invocation, not the discussion

## GitHub App credential precedence and PEM validation
- **Rule:** GitHub writes resolve complete encrypted credentials from the selected `connections.config` **before** falling back to `GITHUB_PRIVATE_KEY`. Changing the worker environment does not repair a malformed `privateKeyEnc`; the backfill intentionally only fills rows where it is absent. Validate both the environment key and the decrypted per-connection key with `crypto.createPrivateKey()` without printing either secret. Repair an existing bad row through explicit credential rotation, not a blanket backfill.
- **Date:** 2026-08-19
- **Source:** slack-connector PR-267 live diagnosis (`SlackTest` environment PEM valid; stored connection PEM failed with `ERR_OSSL_NO_START_LINE`)

## Distributed OAuth connectors require a clean external-workspace acceptance test
- **Rule:** Never treat a provider workspace that already hosts the development app as proof that a new customer installation works. OAuth grants can be workspace-specific, additive, and contaminated by dashboard installs or earlier re-authorisations; Slack can also silently suppress Events API delivery when the installed token lacks an event scope. Before shipping a distributed connector, install it through the product OAuth flow into a fresh second workspace, inspect the returned and live token scopes, exercise the real webhook-to-durable-output path, and test re-authorisation after a required scope changes. Keep provider app configuration in a committed manifest and CI-check its scopes against the backend request.
- **Date:** 2026-08-21
- **Source:** user-confirmed Slack connector production incident (ctxpipe workspace passed because its historical grant masked a fresh installation in a second workspace)
