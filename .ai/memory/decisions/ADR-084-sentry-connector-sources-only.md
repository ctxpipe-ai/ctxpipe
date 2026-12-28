# ADR-084: Sentry connector, Workspace sources only

**Status:** Proposed (accepted when the evaluation on a real Sentry organization passes) | **Date:** 2026-12-25 | **Tags:** connectors, sentry, webhooks, git, workspace-sources, personal-data

## Context

[CTX-2291](https://linear.app/ctxpipe/issue/CTX-2291/connector-sentry) asks for the error issues of Sentry, so that an agent knows which code fails in production, who owns it, and what fixed it. The connector starts on Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)). Auth and webhook follow Buildkite ([ADR-057](ADR-057-buildkite-connector-sources-only.md)), and the limits follow PagerDuty ([ADR-034](ADR-034-pagerduty-connector-git-native-mirror.md)).

Sentry facts that set the design (read on 2026-12-25):

- An [internal integration](https://docs.sentry.io/integrations/integration-platform/internal-integration/) belongs to one Sentry organization. It has tokens that do not expire, and a client secret.
- [`GET /api/0/`](https://github.com/getsentry/sentry/blob/master/src/sentry/api/endpoints/index.py) gives the scopes of the token. It is on `sentry.io` only.
- An organization is in [one region](https://docs.sentry.io/organization/data-storage-location/), `us.sentry.io` or `de.sentry.io`. [The organization read](https://docs.sentry.io/api/organizations/retrieve-an-organization/) gives it in `links.regionUrl`.
- [The issue list](https://docs.sentry.io/api/events/list-an-organizations-issues/) gives at most 100 issues on a page. Without a `query`, it gives only unresolved issues. Its time range is [at most 90 days](https://github.com/getsentry/sentry/blob/master/src/sentry/api/utils.py).
- The list gives `metadata` (file and function), `culprit`, `assignedTo`, `annotations` (linked tickets), `lifetime.count`, and `statusDetails` (the release, or [the commit with its pull request](https://github.com/getsentry/sentry/blob/master/src/sentry/api/serializers/models/commit.py), that resolved the issue).
- The list does not give the first and last release ([the issue detail](https://docs.sentry.io/api/events/retrieve-an-issue/) does), the comments ([their own endpoint](https://docs.sentry.io/api/events/list-an-issues-comments/)), the environments, or the Seer root cause.
- [Rate limits](https://docs.sentry.io/api/ratelimits/) count for each caller and endpoint. `X-Sentry-Rate-Limit-Reset` is in UTC seconds since the epoch. The issue list allows [10 requests a second](https://github.com/getsentry/sentry/blob/master/src/sentry/issues/endpoints/organization_group_index.py) for one user.
- [A webhook](https://docs.sentry.io/integrations/integration-platform/webhooks/) must get its answer within one second. `Sentry-Hook-Signature` is the HMAC-SHA256 of the raw body with the client secret. It does not cover `Sentry-Hook-Timestamp`.

## Decision

1. **Auth:** an organization owner or admin pastes the organization slug, the token, and the client secret of an internal integration. The token has the scopes `org:read`, `project:read`, and `event:read`, and no other: ctxpipe refuses a token with more or fewer. Both secrets are encrypted on `connections.config`. There is no OAuth, no public Sentry app, and no environment variable.
2. **Hosts:** ctxpipe calls `sentry.io` to check the token and to find the region, then only the host of the region. The three hosts are a fixed list in the code, and a redirect is not followed. A self-hosted Sentry is a follow-up, because a URL that a user types is an egress target.
3. **Scope:** a source file `sources/sentry/<name>.md` selects at most 50 projects by slug. The picker lists at most 1,000 projects.
4. **Content:** `sentry/projects/<slug>/project.md`, and `issues/<SHORT-ID>.md` for each error issue with an event in the last 90 days, at most 500 for each project, newest event first. The first event and the count are those of the full life of the issue (`lifetime`). The converter reads only the fields that it renders, so events, tags, and the data of end users never reach a file. People appear by name only.
5. **One request for each page:** a project is one request, and its issues are one request for each 100. A field that needs a request for each issue stays out: the first and last release, the environments, the comments, and the Seer root cause.
6. **No commit for a new event:** the event count is a band (fewer than 10, 10+, 100+, 1,000+), and the last event is a date. An active issue changes its file at most once a day for this reason.
7. **Personal data:** an error title can hold data of an end user. The title and each other text field go through the one-line redaction of `services/connectors/customer-text.ts` ([ADR-059](ADR-059-plain-connector-sources-only.md) has its rules). `services/sentry/named-credentials.ts` then removes the rest of the line after the name of a credential, and the value after `Bearer`. That rule is only for Sentry: it removes too much for text that a person wrote. Traces and logs do not name the organization or the project. Other personal data can remain, and the user guide says so.
8. **Live updates:** each connection has its own URL, `/api/v1/webhook/sentry/:connectionId`, because each integration has its own client secret. The route verifies the signature on the raw body. A signed body with `data.issue` queues one full sync of the connection at the end of a 10-minute window. Other events queue nothing. Sentry does not sign the time, so the route accepts an old delivery; a replay only queues the same sync.
9. **Failures:** a project that is gone (404), has a new slug (302), or is out of reach (403) keeps its files and goes `out_of_access` after three cycles. A 401 marks the connection revoked and keeps every file. The source stays `ok`, and its status comes from the connection at each read, so a reconnect needs no projection. A reconnect needs only a new token, because Sentry hides the client secret soon after it makes the integration, and it queues a sync at once.
10. **Graph:** a project is a `Project` unit and an issue is an `Issue` unit. The key of an issue has the organization slug and the short id, or the number in its URL, so a Sentry URL in a pull request or a ticket links to the issue file. The commit, pull request, and ticket URLs link the other way.

## Alternatives not taken

- **Read the detail of each issue** for the releases and the comments: up to 500 more requests for each project in each sync.
- **Ask for the region in the setup:** one more field that a user can get wrong.
- **Patch one issue from the webhook body:** fresher, but one commit for each event in each Workspace, and the text of the file would depend on two sources.
- **Show in the card if the webhook is set:** Sentry does not tell ctxpipe. The card shows the webhook steps again on request.

## Consequences

- No environment variable, Compose, or CDK change.
- The files do not say since which release an issue exists. They say when it started, and which release resolved it.
- A wrong client secret shows only as a `401` in Sentry. The daily sync still works.
- Removing the connection does not delete the integration in Sentry. The card tells the admin to delete it.
- The pull request does not merge before the owner evaluates the connector in a preview with a real Sentry organization.
- The MCP text that names the searchable content (`mcp/framework/searchable-content.ts`) does not name Sentry yet. That entry changes the tool surface, so it needs a paid OrgBench run, which waits for the approval of the owner.
