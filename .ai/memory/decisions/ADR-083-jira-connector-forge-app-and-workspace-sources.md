# ADR-083: Jira connector, a Forge app of its own and Workspace sources

**Status:** Proposed (the draft pull request of CTX-70 waits for the evaluation of the CTO) | **Date:** 2026-12-27 | **Tags:** connectors, jira, atlassian, forge, webhooks, workspace-sources, security

Ticket: [CTX-70](https://linear.app/ctxpipe/issue/CTX-70).

## Context

Teams on Atlassian plan their work in Jira. Agents need the issue behind a change: the request, the decision in the comments, and the linked issues. ctxpipe has a Confluence connector on a Forge app ([ADR-019](ADR-019-confluence-forge-self-host-and-per-org-atlassian-3lo.md)), a Linear mirror ([ADR-022](ADR-022-linear-connector-git-native-mirror.md)), and Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)).

Atlassian facts that set the design:

| Fact | Source |
| --- | --- |
| Forge sends the product events and an app system token to a remote. The invocation token is signed, and names the app, the installation, and the API base URL of the product and the site. The app system token is valid for at most 4 hours. | [Forge remote essentials](https://developer.atlassian.com/platform/forge/remote/essentials/) |
| `app.apiBaseUrl` of the invocation token changes on June 15, 2027. `app.tenantApiBaseUrl` is the new field. | [Forge remote essentials](https://developer.atlassian.com/platform/forge/remote/essentials/) |
| Life-cycle events exist for an install and a major upgrade. There is no uninstall event. | [Life-cycle events](https://developer.atlassian.com/platform/forge/events-reference/life-cycle/) |
| Jira sends events for issues, comments, attachments and issue links. Events for restricted comments need more scopes. | [Jira events](https://developer.atlassian.com/platform/forge/events-reference/jira/) |
| `POST /search/jql` gives pages of issues with `nextPageToken`. `POST /issue/bulkfetch` gives at most 100 issues, finds a moved issue, and leaves out an issue that it cannot give. `GET /project/search` gives at most 100 projects in a page. `GET /issue/{id}/comment` gives at most 100 comments. All accept `read:jira-work`. | [Jira REST API v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/), [OpenAPI](https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json) |
| An app cannot read an issue that a team-managed project restricts to a role. Atlassian reported this as a bug and closed it without a fix, so it can change. ctxpipe does not depend on it. | [JRACLOUD-79918](https://jira.atlassian.com/browse/JRACLOUD-79918) |
| An app has 65,000 points for each hour, shared by all its sites (Tier 1). The counter starts again at the top of the UTC hour. A 429 has `Retry-After`. Attachments have a burst limit of 300 requests a second on a paid site and 75 on a free site. | [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/) |

## Decision

1. **A separate Forge app and a separate connection type `jira`.** An admin installs each product by itself, and the Confluence app gets no new scope. The generator `buildForgeAppManifestYml` takes the product. The reference manifest is `apps/forge-ctxpipe-agent/jira/manifest.yml`, and a test compares both.
2. **Scopes:** `read:app-system-token` and `read:jira-work`. No write scope, no `read:jira-user` (the issue holds the display names), and no scope for restricted comments.
3. **One webhook route, one handler for each product.** `/api/v1/webhook/atlassian/forge` checks the signature first. For a Jira call, the audience of the token must be its app, and the token must have an end. The product, the site and the app come only from the signed token, never from the request body or a row.
4. **Binding of an install.** ctxpipe trusts the app that the connection saved. A connection with no saved app trusts the app in `JIRA_FORGE_INSTALL_URL`. The code holds no app id. Among the setups of the installer that trust the signed app, the order is: the setup that names the app, then the setup that the person opened last. A setup whose install nobody opened binds nothing. When the last install that the person opened cannot take this one (another site or another app), nothing binds: an older setup can be in another organization. An upgrade event finds only the connection of its installation. A connection with an app of its own does not get the install URL of the deployment. The installer must be an owner or an admin of the organization at that time. An admin who opens the install of a setup that another admin started takes the setup over. A Jira install never binds to a `forge` row, and a Confluence install never binds to a `jira` row. An install with an app that is not trusted changes nothing.
5. **One site, one connection.** Forge has one installation of an app on a site. When a new install binds another connection, ctxpipe marks the earlier connections of this app and site as replaced (`replacedAt`) and revoked at once. They get no token any more, so they must not look connected. A call of a replaced installation that comes late (an install, a token or an event) changes nothing: only a new installation brings the connection back.
6. **Secrets.** The app system token, the Forge API token and the OAuth client secret are encrypted on the row. The stored steps of the provisioning workflow hold no token, and its log holds no operator email. The account link of a Jira connection asks for `read:me` only. A URL that carries a credential does not go into a file, and the traces of Jira requests name no site, project or issue.
7. **Scope.** A source file `sources/jira/<name>.md` holds at most 50 project keys and at most 20 custom field ids. Jira field names are not unique, so the file holds ids. Two Workspaces with different custom fields each get only their own fields.
8. **Content.** `jira/projects/<KEY>/project.md`, `jira/projects/<KEY>/issues/<ISSUE-KEY>.md`, and the attachments of the issue next to it ([ADR-028](ADR-028-git-native-connector-assets.md)). Left out: worklogs, watchers, email addresses, service projects, restricted comments, issues with a security level, issues that a team-managed project restricts to a role (`issuerestriction`), and custom fields that the source file does not name. A linked issue is a key only, because it can be restricted. ctxpipe replaces an email address in a text. An external image is a text with its host, because its URL can be signed or can expire.
9. **Reads.** One request gives 100 issues with their comments and attachment records. Comments that Jira cut need one more request for all these issues of a page. There is no limit by a count of issues. One sync keeps 64 MiB of issue text for each project, the newest issues first, and `project.md` names the oldest issue that it keeps. A sync waits at most 65 minutes for the rate limit, so that it can pass one reset.
10. **Live updates.** An event holds only ids and keys. The sync then reads the changed issues with `bulkfetch`. An issue that Jira does not give any more (deleted, moved, or restricted) loses its files. The sync checks the project type of each issue too, so a project that became a service project gives no request to git.
11. **Revoked access.** After a 401, ctxpipe reads the token of the row again, because Forge can have sent a new one. A refused token marks the connection revoked with a compare-and-set, and keeps every file.
12. **Graph.** The unit kind is `Issue`, with the dedup key `iss:jira:<KEY>@<host>`. An issue URL always gives a link. A key alone counts only when the Workspace mirrors the project, so that text such as `UTF-8` gives no link. When a Linear team and a Jira project have one key, a key alone links to both, and a URL links only to its own tracker.

## Alternatives not taken

- **One Forge app for both products.** A new scope on the Confluence app needs a new consent of each customer, and gives each of them a permission that they did not ask for.
- **OAuth 3LO as the read token.** It acts as one person, and stops when this person leaves.
- **A bare key always links.** Many texts match the pattern of a key.
- **Jira keys of more than 10 characters or with `_` as a bare key.** They match too many constants in code. The URL of the issue works.

## Consequences

- The projection version of the graph goes up, so each Workspace builds its graph one time after the upgrade.
- The app reads each project that its app user can access, not only the projects of the person who set it up. The docs and the scope pull request say so.
- Atlassian sends no uninstall event. A connection shows **Needs reconnect** when the next sync finds that the token expired, up to one day later.
- All customers of the hosted app share one hourly budget. A large first sync can wait for the next hour. A higher tier needs a request to Atlassian.
- A renamed project key keeps its files, and its source names the new key until someone changes it.
- A person must register the hosted Jira app and set `JIRA_FORGE_INSTALL_URL` in production. Until then, hosted ctxpipe shows the setup for an own app.
- The handler for Jira reads both `tenantApiBaseUrl` and `apiBaseUrl`. The check of the Confluence handler reads only `apiBaseUrl`, and needs a change before June 15, 2027.
