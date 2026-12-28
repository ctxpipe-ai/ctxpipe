# ADR-096: Snyk connector, accepted risks only

**Status:** Proposed (not proven against a live Snyk account) | **Date:** 2026-12-29 | **Tags:** connectors, snyk, security, git, workspace-sources, knowledge-graph

## Context

[CTX-2400](https://linear.app/ctxpipe/issue/CTX-2400) asks for Snyk as a connector. The useful knowledge is the decision of a person: which risk the team accepted, why, and until when. A list of open issues is not knowledge. It is a map of open holes, and it changes with each scan. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)), as Buildkite ([ADR-057](ADR-057-buildkite-connector-sources-only.md)) and Plain ([ADR-059](ADR-059-plain-connector-sources-only.md)) do.

Snyk facts that set the design (from its documentation, December 2026):

- **Plan and token.** The [API](https://docs.snyk.io/developer-tools/snyk-api/authentication-for-api) needs the Enterprise plan. A [service account](https://docs.snyk.io/platform-administration/service-accounts/service-accounts) belongs to a group or an organization, not to a person. The built-in role Group Viewer can only read. A personal access token ends after at most 90 days.
- **Regions.** Each [region](https://docs.snyk.io/snyk-data-and-governance/regional-hosting-and-data-residency) has its own API host, and a token works only in its region.
- **Issues.** The [issues of an organization](https://docs.snyk.io/developer-tools/snyk-api/reference/issues) have the flag `ignored`, but no reason, person, or end date. Snyk changes the flag only when it tests the project again.
- **Decisions.** The reason and the end date are in the [ignores of a project](https://docs.snyk.io/developer-tools/snyk-api/reference/ignores-v1) (API v1). For Snyk Code with [consistent ignores](https://docs.snyk.io/scan-fix-and-prevent/fix/prioritize-issues-for-fixing/ignore-issues/consistent-ignores-for-snyk-code), they are in the [policies of the organization](https://docs.snyk.io/developer-tools/snyk-api/reference/policies). The policies of a group are only in early access.
- **Rate limit.** The [REST API](https://docs.snyk.io/developer-tools/snyk-api/rest-api/about-the-rest-api) permits 1,620 requests a minute for each key. Snyk documents no `Retry-After` header.

## Decision

1. **Accepted risks only.** ctxpipe asks Snyk only for issues with `ignored=true` and `status=open`, and it checks both again in the answer. A file shows an issue only with an active decision of a person that ctxpipe can read. For the other issues, a file has only a range of the count for each severity. An error or a log never holds a text of an answer, because a parse error can quote an issue.
2. **The clock of the sync decides when an acceptance ends.** The flag of Snyk can be old. An acceptance with a past end date, or with an end date that is not a time, is not in the file. The daily sync applies this with no event from Snyk. Before the end, the text says that the risk is accepted only until that date, and `expires_at` in the front matter has the nearest end date. A file can thus show an ended acceptance for at most one day, with its end date.
3. **An ignored issue without a readable decision is only a number.** The decision ended, or it is in a group policy or in a `.snyk` file. The file says not to read these issues as accepted.
4. **Auth: a pasted token and a region from a fixed list** (`SNYK-US-01`, `SNYK-US-02`, `SNYK-EU-01`, `SNYK-AU-01`). The region selects the host that gets the token, and a redirect is an error. At connect, ctxpipe reads the projects, the issues, and the ignores one time, so a missing plan or permission shows at once. A reconnect keeps the region.
5. **Scope:** a source selects at most 100 projects by id. The id of the organization is in the scope, because each read needs it. The name is only for people.
6. **One folder for each project:** `snyk/projects/<id>/`. A new name or repository does not change the path. `project.md` has the first 100 accepted risks, and `accepted-risks-<n>.md` has the next ones.
7. **Requests:** two for each organization, one or two for each project, and more only for more than 100 ignored issues. The policies are read one time for each organization, and only when a Snyk Code issue needs them. After a `429`, ctxpipe waits for `Retry-After` or one minute, at most three times. Then the sync makes no more requests.
8. **An incomplete list is an error.** A failed page, a repeated cursor, or more than 10,000 items never gives a shorter list. The files of that project stay, and the other projects continue.
9. **A source with a problem continues to sync.** The adapter gives no `unreachable` scope, because the sync skips an `out_of_access` source. Then an ended acceptance of another project would stay. `syncStatus` shows the problem of the project.
10. **A dead token** marks the connection revoked. A `401` can also come from the plan, so ctxpipe asks Snyk one more time before it does this. The files stay until a reconnect.
11. **Text of people:** a reason loses email addresses and credentials. A value after a credential name (`password: x`) goes away, and the rest of the line stays. The file has the display name of the person who accepted the risk, because the decision has no meaning without its owner.
12. **Graph:** a project mentions the GitHub repository that Snyk scans, and the folder of its target file. The ids of a CVE, a CWE, or a Snyk issue do not count as Linear issue ids.
13. **No webhook.** The Snyk webhooks are in beta, and the documentation names no event for an ignore. The daily sync and **Sync now** update the files.

## Differences from CTX-2400

1. ctxpipe reads the issues of each selected project, not of the full organization. It thus never receives an issue of a project that nobody selected.
2. The token of a service account can also end. The product page and the setup say so.
3. A Snyk Code issue shows the path of its file, but no line, code, or data flow. Without the path, a reader cannot find what the decision is about.

## Alternatives not taken

- **All issues, or the open ones:** the files would tell each reader of the repository where the open holes are.
- **Remove an acceptance some days before its end:** the file would then be wrong while the acceptance is still active.
- **OAuth:** it needs an app that an admin registers in Snyk. A pasted token works in the same way on a self-hosted ctxpipe.
- **Group policies:** the endpoint is in early access, so its form can change.

## Consequences

- **Visibility:** each reader of the Workspace repository can see the accepted risks. The product page says this before the setup.
- **Git history** keeps an acceptance after its end.
- **A revoked connection** cannot remove an ended acceptance. The end date in the file stays correct.
- **Not confirmed on a live account:** the join of a Snyk Code policy to an issue by `snyk/asset/finding/v1`, the answer of an organization without the API, and the effect of the filter `scan_item.id`. The client fails closed: an issue that does not join is only a number.
