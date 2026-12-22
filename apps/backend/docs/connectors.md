# Connector rules

Rules for source connectors, and for Slack, Atlassian, GitHub App and OAuth installs. Design steps: the [source-connectors skill](../../../.agents/skills/source-connectors/SKILL.md).

## Connector OAuth popup completion
- **Rule:** when the backend owns an OAuth callback, return a tiny same-origin HTML relay that writes the result to `localStorage` and closes the popup; the opener should listen for the storage event and also poll for popup close before refreshing connector queries. Avoid routing popup completion through the full UI app unless the user intentionally continues setup inside that window.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Read connections.config through the Zod schema of its type, not ad hoc typeof checks
- **Rule:** read through the Zod schema for that `type` (e.g. `forgeConnectionConfigSchema` via `tryParseForgeConnectionConfig` or `parseForgeConnectionConfig`), not ad hoc `typeof`/`trim` on `Record<string, unknown>`. Centralize defaults and normalisation (trim, empty→null) in the schema with `preprocess`/`transform` where needed
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## New source connectors are git-native and follow Linear/Notion, not Confluence
- **Rule:** This is how to **build new control planes**; do not retrofit Linear, Notion, Slack or Confluence. Identity, encrypted secrets and repository binding live on `connections.config` jsonb ([ADR-018](../../../.ai/memory/decisions/ADR-018-unified-connections-table.md), [ADR-022](../../../.ai/memory/decisions/ADR-022-linear-connector-git-native-mirror.md), [ADR-023](../../../.ai/memory/decisions/ADR-023-notion-connector-git-native-mirror.md)). Do **not** copy Confluence's control plane (`*_sync_targets` tables, config-PR columns, channel or space catalogues in Postgres, dirty-entity flush tables); `confluence_sync_targets` stays as legacy Confluence only, and no new connector-specific tables. Connector **config** lives in `<slug>/config.yaml` and changes through a PR; **content** may commit to the target branch. Prefer Markdown. A connector that is thinner than a git-native mirror (for example Slack intent capture) stays thinner: omit `pendingConfig*`, `*/config.yaml` and config-push remirror unless the product has a reviewed scope file. Hosted and self-host run the same code; self-host traffic never goes through ctxpipe SaaS (no proxy, relay, gateway or hosted OAuth app). Process: [source-connectors skill](../../../.agents/skills/source-connectors/SKILL.md).
- **Category:** convention
- **Date:** 2026-08-19
- **Source:** user direction after Linear, Notion, and Slack (PR #267); user correction during Slack `slack_sync_targets` unification (PR #267)

## Connector assets are durable git files
- **Rule:** Across existing and new source connectors, copy provider-declared file attachments and explicit embedded external media into deterministic git paths and rewrite Markdown to relative links ([ADR-028](../../../.ai/memory/decisions/ADR-028-git-native-connector-assets.md)). Ordinary hyperlinks and link-only attachment records stay links; Linear GitHub PR/commit references remain reference-only. Use the shared connector asset boundary: HTTPS + DNS-pinned public addresses for external media, provider credentials only on trusted hosts and stripped on cross-host redirects, 25 MiB per asset / 100 MiB per entity, safe fallback stubs, binary git-SHA no-op checks, and stale-asset pruning.
- **Category:** convention
- **Date:** 2026-08-21
- **Source:** user-confirmed cross-connector image/file capture policy

## Scoped-mirror rebound with matching config.yaml starts content sync
- **Rule:** After context-repo delete/recreate or rebind, a `draft` binding whose `<slug>/config.yaml` already matches the selected scope must start `initial_sync` (no config PR, `configPrEnqueued: false`, UI honours that). A matching live scope stays a no-op. Applies to Linear, Notion, PagerDuty, and Confluence (Confluence also starts content from the config workflow when yaml is unchanged). Slack has no yaml PR. Ingest after a connector git write goes through `runConnectorRepositoryIngestionWorkflow` (that helper owns logger context).
- **Category:** convention
- **Date:** 2026-09-22
- **Source:** production Linear stall after ctxpipe-context recreate; copied to sibling scoped mirrors

## Connector product vs self-host docs
- **Rule:** each scoped-mirror connector (Linear, Notion, Confluence, PagerDuty) has a **hosted product page** at `apps/docs/content/docs/(guide)/connections/source-connectors/<slug>.mdx` and a **self-host operator page** at `apps/docs/content/docs/self-hosting/<slug>.mdx`. The shared setup flow (connect, add to Workspaces, merge the pull request), the sync model (webhooks, the daily full sync, **Sync now**), and the troubleshooting for all tools are on the Connections page (`connections/index.mdx`). Do not repeat them on a connector page. A hosted scoped-mirror page uses these headings in this order, for each one that has content: **What is mirrored**, **Connect <tool>** (only the steps that differ from the shared flow), **Source file**, **Files in the repository**, **Check the setup**, and **Troubleshooting**. A page can add a section that only its tool needs, for example the data-flow diagram and the prerequisites of Confluence, or how PagerDuty updates arrive. GitHub (a git source) and Slack (capture on request) use their own layouts. Add **Troubleshooting** only for problems that are specific to the tool; otherwise end the page with a link to `/docs/connections#troubleshooting`. The hosted page describes user setup. It does not tell how to create the provider OAuth app: that is on the self-host page, which links back to the hosted page. For a new connector, add the slug to `source-connectors/meta.json`, add a row to the connectors table in `connections/index.mdx`, and add a row to the table in `workspaces/settings.mdx#source-file-format` (path and scope keys).
- **Category:** convention
- **Date:** 2026-08-20, changed 2026-10-25 (CTX-1024: the shared content moved to the Connections page)
- **Source:** notion-docs branch; docs pass in PR #492

## Atlassian Forge install intent flow
- **Rule:** use org-scoped `POST /:orgSlug/api/v1/atlassian/installation` to set `forge_installations.status='pending'` + `installed_by_user_id`, enforce one pending per user via partial unique index, resolve webhook first by `cloud_id` then by installer-account join; keep UI status focused on `isLinked`/`isInstalled` and remove linked-site fields
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Atlassian multi-site ambiguity mitigation
- **Rule:** when Marketplace install can target different Confluence clouds under one Atlassian account, prefer explicit in-product/support documentation instructing admins to install on the intended cloud (URL `state` and post-event `accessible-resources` checks are insufficient here)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Atlassian Confluence config contract
- **Rule:** keep setup prerequisites and scope editing separate in UI, but persist both space scope and sync target through a single backend contract (`GET/POST /:orgSlug/api/v1/connectors/atlassian/config`); enqueue `confluence-sync-content` in OpenWorkflow after save and for Confluence webhooks (incremental mode).
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Notion database mirror contract
- **Rule:** mirror each selected Notion data source as a database folder containing `index.md`, a generated `table.csv` aggregate, and canonical per-row `rows/<row>/index.md` files with row-local `assets/` ([ADR-028](../../../.ai/memory/decisions/ADR-028-git-native-connector-assets.md)). Keep row Markdown as the retrieval-friendly source of page properties, body content, and relative asset links; treat CSV as a human-readable tabular companion.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Slack Events API bot green-dot is an app-settings toggle
- **Rule:** HTTP Events API bots are grey until **Always Show My Bot as Online** is on in [api.slack.com/apps](https://api.slack.com/apps) → **App Home** / **Bot Users** (Marketplace apps: Live App Settings). Slack then sets `always_active: true`; clients show a green dot even though `presence` stays `away`. `users.setPresence` cannot force a bot online. Socket Mode does **not** restore RTM-style connected=green and is the wrong production delivery path (Marketplace requires HTTP). Leave Socket Mode **off** for ctxpipe (`POST /api/v1/webhook/slack`). The toggle is a liveness lie — same one Claude/Cursor use — not a second event-delivery protocol.
- **Category:** convention
- **Date:** 2026-08-20
- **Source:** user feedback after first successful Slack capture (PR-267); Slack [presence docs](https://docs.slack.dev/apis/web-api/user-presence-and-status) Events API bots section

## Slack Events ACK first; the first status is the worker
- **Rule:** After signature, event-shape and installed-connection checks, return HTTP 200 to Slack before you await OpenWorkflow or Postgres. An awaited enqueue can pass Slack's deadline of about three seconds and cause 499 retries; on PR previews each retry can wake and replace a booting worker. Enqueue asynchronously, publish a terminal status when the enqueue fails, and debounce worker wakes past the retry burst. **ctx| agent working…** comes from `slack-mention-agent`, not from the webhook, so on a sleeping PR worker the first status takes 10–20 s of boot (a warm worker takes about 1–3 s). Do not diagnose that delay as slow Slack Events. For a faster first status, post it from the webhook (the bot token is on that request) and let the job `chat.update` it.
- **Category:** workflow
- **Date:** 2026-08-20
- **Source:** slack-connector PR-267 live diagnosis (499 webhook retries and three replacing worker deploys); user feedback after first successful Slack capture (PR-267)

## Proof of a Slack capture
- **Rule:** The Event Subscriptions Request URL is one setting for the whole Slack app, not one per install, so OAuth can succeed against a PR `AUTH_BASE_URL` while `app_mention` still goes to production (or nowhere). To test on a PR environment, point the URL at that environment's `/api/v1/webhook/slack` and mention the bot through autocomplete. `POST /api/v1/webhook/slack` returns 200 for skipped events, a dead worker and a good enqueue, and `GET …/connectors` 200 or `status === installed` only means Postgres has an installed row. A working capture shows all three: a **new** webhook POST after the mention, **ctx| agent working…** in the thread, and a git commit under `slack/`. After a reconnect, no new webhook means the message was not an `app_mention`. `chat.postMessage` swallows `not_in_channel`, so you get silence, not an error.
- **Category:** workflow
- **Date:** 2026-08-19
- **Source:** slack-connector live test (PR-267; zero webhook logs on mention); slack-connector PR-267 live debug (no webhook after the rebind)

## Slack channel-top-level mention is not a channel capture
- **Rule:** Capture requires `event.thread_ts` (a mention **inside** an existing thread). A channel-top-level `@bot capture` has no `thread_ts`; do **not** collapse to mention `ts` and snapshot the invocation. The webhook posts a refusal in-thread and does not enqueue `slack-mention-agent`. Mentioning on the channel-visible parent of a thread is the same signal (Slack omits `thread_ts`); tell the user to reply in the thread. Do not treat a success status on a channel-top-level mention as proof of engineering context.
- **Category:** workflow
- **Date:** 2026-08-20
- **Source:** user correction after `@ctxpipe-dev capture` in-channel (PR-267); git wrote the invocation, not the discussion

## GitHub App credential precedence and PEM validation
- **Rule:** GitHub writes resolve complete encrypted credentials from the selected `connections.config` **before** falling back to `GITHUB_PRIVATE_KEY`. Changing the worker environment does not repair a malformed `privateKeyEnc`; the backfill intentionally only fills rows where it is absent. Validate both the environment key and the decrypted per-connection key with `crypto.createPrivateKey()` without printing either secret. Repair an existing bad row through explicit credential rotation, not a blanket backfill.
- **Category:** convention
- **Date:** 2026-08-19
- **Source:** slack-connector PR-267 live diagnosis (`SlackTest` environment PEM valid; stored connection PEM failed with `ERR_OSSL_NO_START_LINE`)

## Distributed OAuth connectors require a clean external-workspace acceptance test
- **Rule:** Never treat a provider workspace that already hosts the development app as proof that a new customer installation works. OAuth grants can be workspace-specific, additive, and contaminated by dashboard installs or earlier re-authorisations; Slack can also silently suppress Events API delivery when the installed token lacks an event scope. Before shipping a distributed connector, install it through the product OAuth flow into a fresh second workspace, inspect the returned and live token scopes, exercise the real webhook-to-durable-output path, and test re-authorisation after a required scope changes. Keep provider app configuration in a committed manifest and CI-check its scopes against the backend request.
- **Category:** testing
- **Date:** 2026-08-21
- **Source:** user-confirmed Slack connector production incident (ctxpipe workspace passed because its historical grant masked the fresh Tru Rec installation path)

## Connector provider reads scale with the data, and full imports resume at the unfinished page
- **Rule:** Source-connector provider calls scale linearly with the amount of data: one request per page of entities or per webhook entity, with related fields batched into that request. They do not scale with the number of relations on each entity (one request per comment, author or parent). A setup catalogue is one query; extra requests are only later pages of that query. A scoped-mirror initial sync checkpoints one OpenWorkflow step per provider page: the step name is the scope id and the page index, and the stored result is the cursor and the rendered text files. Git gets one commit after those pages, so a crash refetches only the page that was not stored. Follow [source-connectors](../../../.agents/skills/source-connectors/SKILL.md) steps 6 and 7 when you design or change an integration.
- **Category:** convention
- **Date:** 2026-09-28
- **Source:** user, after Linear relation getters issued one request per comment, user, and team during a large import; user, after a Linear initial sync held the whole mirror in one step and a crash refetched the workspace
