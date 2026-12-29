# ADR-095: Bitbucket Cloud connector: private repositories and pull requests

**Status:** Accepted (epic [CTX-2288](https://linear.app/ctxpipe/issue/CTX-2288), 2026-12-29) | **Date:** 2026-12-29 | **Tags:** connectors, bitbucket, git, credentials, webhooks, rate-limits, workspace-sources

## Context

[ADR-085](ADR-085-gitlab-connector-private-repositories.md) gave ctxpipe the private repositories of gitlab.com. Teams on Bitbucket Cloud need the same. Bitbucket has no query that gives a page of pull requests with their comments, and it allows only [1,000 API requests an hour](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) for one identity. Git over HTTPS has its own limit of 60,000 an hour. Bitbucket removed its issues and wikis, so pull requests are the only items.

## Decision

1. **The design of ADR-085 holds** for the connection, the plain git source, the approval check, the sandbox, a revoked token and the projection version. This ADR records only what is different.
2. **One credential function for each host.** `plainGitReadCredential({ orgId, url })` replaces the GitLab function. `plain-git-hosts.ts` maps an origin to its git user name, its connections and its access check. A git credential is a user name and a token. Bitbucket accepts the user name `x-token-auth` with each kind of token, and the API accepts each kind as a Bearer token. The [docs for API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) say so too, so the setup asks for no email. The mirror has the same approval as the plain git source: before each access check and each read, also after a reconnect, GitHub must confirm that the GitHub App of the org covers the Workspace repository. Else a member could name the connection in a Workspace of their own, and learn which repositories the token reads.
3. **The admin gives one repository with the token.** No endpoint tells the scopes or the reach of a token, and a repository token can list nothing. ctxpipe reads the branches and the pull requests of this repository, and names the permission that is missing. When Bitbucket sends the `x-oauth-scopes` header, which its docs do not describe, ctxpipe refuses each scope that is not one of the two that it needs: to read repositories and to read pull requests. Some scopes that write have no `write` in their name, for example `webhook`.
4. **At most 600 API requests in a rolling hour for each connection.** The count is on the connection, under a row lock, and takes one request just before it is sent. All sources, Workspaces, webhook reads, access checks, and the token check and the list of the setup share it. The rest of the 1,000 stays for other tools. The client stops on a 429 or on `X-RateLimit-NearLimit`, and does not wait, because Bitbucket documents no `Retry-After`.
5. **A stopped sync goes on.** For each repository, the connection holds two positions. Changes after the last sync are read the oldest first, and the position moves with each one. The import goes back in time, the newest of all repositories first. All that one sync holds in memory has one limit too, 64 MiB: the texts, the paths and the files. A pull request whose comments or paths did not come gets no file; the connection keeps its number, and a later sync reads it. A stop queues one more full sync an hour later, and that sync starts at the positions. ctxpipe saves them after each Workspace took its write, so a crash or a dropped write reads the same content again. A stop deletes no file, and the source shows that pull requests are missing. A list that has more than 100 pages in one sync stops with an error. The other repositories go on, the files and the position stay, and the source is not complete.
6. **The changed paths come from git.** One blobless fetch gives the paths of all merged pull requests of a repository: about 11 seconds and 57 MB for a public repository with 8,000 pull requests. The diffstat endpoint costs one request more for each pull request. For the pull request that we compared, both gave the same paths. When the repository does not hold the commits, for example of a declined pull request from a fork, one diffstat request gives the paths. When that fails too, the file says that the list is not available. The fetch has a limit of 3 minutes and 1 GiB, and the compare of one pull request has a limit of 30 seconds. Over it, the files name no changed path.
7. **The mirror is a Workspace source of the provider `bitbucket`** (`sources/bitbucket/<name>.md`, at most 50 `repositories`), with files `bitbucket/pull-requests/<workspace>/<repository>/<id>.md`. The first import reads the 200 merged and declined pull requests that changed last. One list page gives 50 of them, and a pull request costs one request for each 100 comments: about 205 requests for a repository. The daily sync reads the changes of the last two days again, because the commit of a queued write can fail.
8. **No sync deletes a pull request file.** Bitbucket opens no merged or declined pull request again, so an older file stays true.
9. **Left out:** open pull requests and drafts, comments that are `pending` or `deleted`, diffs, builds and uploads. Only display names: a mention with an account id becomes `[mention]`, and an email address becomes `[email address]`.
10. **Webhook:** `/api/v1/webhook/bitbucket/:connectionId`. ctxpipe verifies `X-Hub-Signature`, an HMAC-SHA256 of the raw body. All webhooks of a connection have one secret, because Bitbucket lets the admin type it, in contrast to GitLab. The browser makes the secret, so no response holds it. The header with the event name is not signed, so the kind of event comes from the body. The signature has no time, so a repeated delivery is possible: it only starts a new read. A push does not name the default branch, so ctxpipe asks git for it.
11. **The graph is the one of GitHub.** A pull request is a `PullRequest` with the key `bb:<workspace>/<repository>#<id>`. In a Bitbucket file, only `pull request #12` is a reference to the same repository, because `#12` alone can name an issue of another tool.

## Alternatives not taken

- **The activity feed for new comments:** it has no filter, and more than half of its entries were `update` events. A late comment raises `updated_on`, so the list finds it.
- **Wait for the limit in the run:** it holds a worker slot for up to an hour.
- **OAuth app or Forge app:** it needs an app and a secret for each deployment.
- **Bitbucket Data Center:** it has another API, and its host is a value that a user types. See ADR-085.

## Consequences

- The first import takes about 2 to 4 hours for 10 repositories, and 11 to 17 hours for 50.
- Bitbucket shows no end date of a token, so the card cannot warn before it.
- ctxpipe shows the pull requests of a renamed repository as not readable, until a person changes the source file.
- The live proof is a condition of the merge. It must show that each kind of token works with git and with the API, and if Bitbucket sends the `x-oauth-scopes` header.
- The MCP text of the folder (`FOLDER_KINDS`) waits for the owner's approval of a paid run. Search finds the files without it.
- No env, Terraform, Compose or CDK change.
