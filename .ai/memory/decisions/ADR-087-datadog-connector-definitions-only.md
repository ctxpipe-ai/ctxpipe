# ADR-087: Datadog connector, definitions only

**Status:** Proposed (not proven against a live Datadog account) | **Date:** 2026-12-27 | **Tags:** connectors, datadog, git, workspace-sources, knowledge-graph

## Context

[CTX-2293](https://linear.app/ctxpipe/issue/CTX-2293) asks for Datadog as a connector: who owns a service, what its monitors watch, its SLO targets, and the runbook notebooks. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)), as Buildkite ([ADR-057](ADR-057-buildkite-connector-sources-only.md)) and Plain ([ADR-059](ADR-059-plain-connector-sources-only.md)) do.

Datadog facts that set the design (from its documentation, December 2026):

- One access token replaces the pair of an API key and an application key. A [service access token](https://docs.datadoghq.com/account_management/service-access-tokens/) (`ddsat_`) belongs to a service account. A [personal access token](https://docs.datadoghq.com/account_management/personal-access-tokens/) (`ddpat_`) belongs to a person and lives at most one year. Each token has its own scopes.
- The [site](https://docs.datadoghq.com/getting_started/site/) sets the API host. The two US government sites do not have the [v3 entity schema](https://docs.datadoghq.com/internal_developer_portal/software_catalog/entity_model/).
- [`GET /api/v2/validate_keys`](https://docs.datadoghq.com/api/latest/authentication/) needs no scope. It tells a dead token from a missing scope.
- No endpoint gives the scopes of the calling token without an admin scope.
- The lists are the [entities of the Software Catalog](https://docs.datadoghq.com/api/latest/software-catalog/) (`apm_service_catalog_read`), the [monitors](https://docs.datadoghq.com/api/latest/monitors/) (`monitors_read`), the [SLOs](https://docs.datadoghq.com/api/latest/service-level-objectives/) (`slos_read`), and the [notebooks](https://docs.datadoghq.com/api/latest/notebooks/) (`notebooks_read`). Version 2 of the notebook read is a preview, so ctxpipe uses version 1.
- The [rate limits](https://docs.datadoghq.com/api/latest/rate-limits/) have no fixed numbers. A `429` answer gives the seconds to the reset in `X-RateLimit-Reset`.

## Decision

1. **Auth: a pasted access token and a site from a fixed list.** The site selects the host that gets the token, so there is no free URL. The list has US1, US3, US5, EU1, AP1, AP2, and UK1. A redirect is an error. At connect, ctxpipe checks the token and one read for each of the four scopes, names each scope that is missing, and saves the token encrypted. The setup asks for only the four scopes. ctxpipe cannot refuse a token with more, because it cannot see them, and the setup says so.
2. **A reconnect keeps the site and the Datadog organization.** Another organization gets `409`, because its files would replace the files of the first one. A reconnect makes each `out_of_access` source `ok` and queues a sync at once, which checks it.
3. **Scope:** a source selects team names, service names, or notebook ids. The caps are 20 teams, 50 services, and 50 notebooks. The definitions of one list have at most 32 MB. A larger list is an error, and no file goes away.
4. **One folder for each scope item:** `datadog/teams/<team>/`, `datadog/services/<service>/`, and `datadog/notebooks/<id>/`. The sources sync gives ownership by folder, so a flat `datadog/monitors/<id>.md`, which CTX-2293 proposed, cannot have two owners. A monitor that a team and a service share has a file in each folder.
5. **Definitions only.** A file has no metric, state, status, error budget, or mute. A monitor file does not have the time of the last edit, because a mute changes that time. The schemas of the client drop each field that no file shows.
6. **An incomplete list is an error.** The read of a list ends only at an empty page. A failed page, an item that comes back again, fewer items than the total that Datadog gave, or an answer without a list throws. The sync then keeps the files of that item and writes the other items. Last, the workflow run fails and names the items (`assertCompleteSync`), so a sync that is not complete does not report success. ctxpipe filters each list again by the exact tag, because the filter of Datadog can match more.
7. **Failures:** a `401` or a `403` with a dead token marks the connection revoked, with a compare and set on the token ciphertext. A missing scope, a deleted notebook, or a list above the cap counts toward `out_of_access` after three cycles. An outage and a rate limit do not count. After a rate limit that does not end, the sync makes no more requests. A team or a service with no content is not an error.
8. **Text of people:** ctxpipe drops creators, editors, and email contacts. Monitor messages, descriptions, and notebook text lose email addresses. The shared module `customer-text.ts` does this with the new policy `technical`: it is `credential-links` without email addresses. An SSH remote stays. Queries, titles, and tags also lose credential parameters. A URL that is refused is never the text of its own link. The shared phone rule is not in use, because it also removes thresholds and account ids. The output of the other connectors does not change. An image becomes its alt text.
9. **Graph:** the kinds are `Service`, `Team`, `Monitor`, `SLO`, and `Notebook`. A file has the key `ent:datadog:<organization>:<kind>:<id>`. A service links to its owner teams, and to the repository and the package of its code locations. A monitor links to its services and teams, and an SLO to its monitors. An SLO file has the Datadog address of each monitor, not the path of its file, so a change of the scope does not change the file. A key with no document is not a broken link: the scope does not have to hold the target. The projection version does not change, because no Workspace has a Datadog file yet.
10. **No webhook.** The daily sync and **Sync now** update the files. Datadog documents no signature for its webhooks, and a definition changes rarely.

## Differences from CTX-2293

1. The paths have one folder for each scope item (decision 4), not one flat folder for each kind.
2. The US government sites are not in the list of sites (decision 1).
3. ctxpipe cannot refuse a token with more scopes (decision 1).
4. The notebooks use version 1 of the API, because version 2 of the read is a preview.

## Alternatives not taken

- **An API key and an application key:** two secrets, and an API key can also submit data.
- **OAuth:** it needs an application that Datadog reviews. A pasted token works in the same way on a self-hosted ctxpipe.
- **Dashboards:** they are layouts of queries with little text.

## Consequences

- **Freshness:** a change arrives in at most a day.
- **Personal data:** a name or a phone number in a message or a notebook can remain. The product page says so.
- **Visibility:** a reader of the Workspace repository can see content that Datadog limits to a role, when the service account can read it.
- **Not confirmed on a live account:** the meaning of `meta.count` in the entity list, the exact match of the tag filters, the answer to a missing scope, and the read of the current user with a service access token. The client accepts each documented form.
