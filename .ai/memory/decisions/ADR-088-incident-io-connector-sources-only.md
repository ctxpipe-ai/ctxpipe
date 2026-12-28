# ADR-088: incident.io connector, Workspace sources only

**Status:** Proposed (built in [CTX-2294](https://linear.app/ctxpipe/issue/CTX-2294), in evaluation) | **Date:** 2026-12-27 | **Tags:** connectors, incident-io, webhooks, git, workspace-sources, personal-data

## Context

Agents need the incidents of an organization: what failed, what the team decided, and which follow-ups are open. PagerDuty ([ADR-034](ADR-034-pagerduty-connector-git-native-mirror.md)) gives alerts. incident.io also holds the summary, the follow-ups, and the post-mortem. The connector starts on Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)): no sync repository on the connection, no `<slug>/config.yaml`.

Facts of the vendor that set the design, from its [API reference](https://docs.incident.io/api-reference/introduction) and its [OpenAPI specification](https://api.incident.io/v1/openapiV3.json) on 2026-12-27:

- **Auth:** an [API key](https://docs.incident.io/admin/api-keys) with roles. `viewer` is "View data", `catalog_viewer` is "View catalog", and `global_access` is "View all incident data", which includes private incidents. `GET /v1/identity` gives the roles of the key and the URL of the dashboard, but no organization id.
- **Rate limits:** [1,200 requests a minute](https://docs.incident.io/api-reference/introduction#rate-limits) by default, but only 60 a minute for the incident list and 60 a minute for the content of a post-mortem. A 429 has `Retry-After` in seconds.
- **Private incidents:** `visibility` is a field of an incident. The incident list has no filter for it.
- **Post-mortems:** `GET /v1/postmortem_documents` lists the documents. The text is one request for each document, as Markdown. That request can answer 402 when the organization has no credits left for the feature.
- **Webhooks:** an admin adds an endpoint in the settings. No API makes one. incident.io [signs with the Svix scheme](https://docs.incident.io/api-reference/webhooks): HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<raw body>`, and a secret `whsec_…` for each endpoint. A private event holds only an id. Events can come out of order.

## Decision

1. **Auth:** an organization owner or admin pastes an API key. ctxpipe checks it with `GET /v1/identity`. The key needs "View data" and "View catalog". ctxpipe accepts "View all incident data", and refuses each other role and each team role, because such a role can write. The key and the signing secret are encrypted on the connection. Hosted and self-hosted ctxpipe use the same flow, with no environment variable.
2. **Identity of the organization:** the slug in the dashboard URL. A reconnect replaces the key of the same organization and refuses another one. After a rename of the slug, the admin adds a new connection.
3. **Scope:** a source file `sources/incident-io/<name>.md` selects 1 to 20 severity ids. Each severity has its own folder, because the sources sync gives ownership by path prefix.
4. **Content:** for each severity, the newest 500 public incidents of the last 90 days, the same limits as PagerDuty. Triage, declined, canceled, merged, and test incidents stay out.
   - `incident-io/severities/<severityId>/incidents/<reference>.md` holds the incident, its key times, its follow-ups, and the Catalog services and teams that it refers to. Other Catalog types, such as customers, stay out.
   - `<reference>.post-mortem.md` beside it holds the post-mortem that was written in incident.io. A post-mortem in another tool gives only its link.
   - All text goes through the shared redaction (`services/connectors/customer-text.ts`, policy `"full"`). People appear by name only. A post-mortem image becomes a text stub.
5. **Private incidents:** the client replaces an incident whose `visibility` is not `public` with null before it reads another field. Thus a private incident gives no file, no log line, no error text, and no count. Follow-ups and post-mortems are joined only to public incidents. ctxpipe reads the incident list after the follow-ups, and one more time after it read, or tried to read, a post-mortem of the severity. It drops an incident that is not public in the later list, so text from after the change does not reach git. A public incident that becomes private leaves the list, and the next sync deletes its files.
6. **Reads:** the follow-ups, the post-mortem list, the Catalog, and the teams are one list read for each sync. An incident adds no request, except for a new or changed post-mortem. The connection keeps a short hash for each copied post-mortem: the versions of the incident and of its documents, and the git blob of the copy. An equal hash needs no new read, so an edit in the Catalog costs no post-mortem read, and a copy that is missing in one Workspace is read again. One sync reads at most 300 post-mortems, about 5 minutes at the limit of the vendor. The others wait for the next sync.
7. **A list that ctxpipe cannot read to its end fails the full sync**, and no file changes. A page cap, a repeated cursor, or a full page with no paging data is an error. A missing item is a delete, and an incident can move between severities, so a patch of the other severities could delete its only copy.
8. **Live updates:** each connection has its own webhook URL, `/api/v1/webhook/incident-io/:connectionId`, as Buildkite does ([ADR-057](ADR-057-buildkite-connector-sources-only.md)). The route verifies the signature on the raw body with a tolerance of 5 minutes, checks the headers before it reads the connection, reads only the event name, and queues one full sync for each 10-minute window. It stores no event. The endpoint also gets `private_incident.incident_updated_v2`, so that an incident that became private leaves git at the next window and not at the daily sync.
9. **Failures:**
   - 401 marks the connection revoked (compare-and-set on the key ciphertext) and keeps every file. A reconnect starts a sync at once.
   - 402 or 403 on a post-mortem stops the post-mortem reads of this sync. The incidents and follow-ups still sync, the last copy stays (in the folder of the earlier severity, when the incident moved), and the connector card and the source show the reason. The next sync tries again.
   - 403 on another read keeps the files and shows the lost permission.
   - A deleted severity keeps its files and counts toward `out_of_access` after three cycles.
10. **Graph:** an incident is an `Incident` unit and a post-mortem is a `Document` unit. The Markdown links join them, and the ticket links resolve as the other cross-tool references do ([ADR-033](ADR-033-graph-ontology-v2.md)).

## Alternatives not taken

- **OAuth:** incident.io has no OAuth application that other products can register for its API.
- **All incidents in one folder, with the severity as a filter:** two sources of one Workspace could own the same file.
- **Incident types or teams as the scope:** each organization has severities, but types and teams are optional.
- **A sync of one incident from the event:** the events come out of order, and the full sync also finds an incident that left the scope.
- **Refuse a key with "View all incident data":** the filter does not depend on the key, and a refusal gives no more safety for a key with only "View data".
- **Updates, the timeline, and Slack messages:** high churn, and more personal data than the summary and the post-mortem.

## Consequences

- **Git history keeps the old text.** When a public incident becomes private, ctxpipe deletes the files, but the earlier commits hold them. The docs say so.
- **A public text can name a private incident.** ctxpipe cannot find such a mention in a summary or in a post-mortem.
- **Freshness:** an incident is about 10 minutes old at most, or a day without the webhook. incident.io sends no event for a change of the post-mortem text, so that change can wait for the daily sync.
- **Service names in plain option fields** do not sync, only Catalog entries.
- **Unconfirmed until a run with a real organization:** which role gives access to the text of a post-mortem (the scope `in_app_postmortem_markdown_exports.view`), which plan includes API keys and webhooks, and whether an export of a post-mortem can hold text from a private stream.
