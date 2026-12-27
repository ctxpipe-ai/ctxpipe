# ADR-085: GitLab connector: private repositories, merge requests and issues

**Status:** Accepted (epic [CTX-2288](https://linear.app/ctxpipe/issue/CTX-2288), 2026-12-25) | **Date:** 2026-12-25 | **Tags:** connectors, gitlab, git, credentials, webhooks, workspace-sources

## Context

A repository outside GitHub worked only when it was public: a plain git source (`sources/git/…`) that ctxpipe reads with no credential. Teams with private code on GitLab could not use ctxpipe. The owner wants read access only: a Workspace repository on GitLab is out of scope ("One day").

The work has two parts. The first one is the connection, the private repositories and the push webhook. The second one is the mirror of merged merge requests, issues and epics (decisions 9 to 14).

## Decision

1. **Auth:** an organization owner or admin pastes an access token of gitlab.com with only `read_api` and `read_repository` ([scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/)). There is no OAuth app and no `GITLAB_*` environment variable, so hosted and self-host use the same flow. A group or project token needs Premium or Ultimate on gitlab.com ([group](https://docs.gitlab.com/user/group/settings/group_access_tokens/), [project](https://docs.gitlab.com/user/project/settings/project_access_tokens/)). A [personal token](https://docs.gitlab.com/user/profile/personal_access_tokens/) works on each plan. The backend checks the scopes with [`/personal_access_tokens/self`](https://docs.gitlab.com/api/personal_access_tokens/#self-inform), and that the token can read the code of one project or more. The token is encrypted on `connections.config`.
2. **The repository stays a plain git source.** The file names a URL, and no connection and no token. `gitlabReadToken({ orgId, url })` gives the token of a read. It answers only for an `https://gitlab.com/` URL that a merged plain git source of the organization names, because a member can add a repository through the API with no source file. It reads only the connections of that organization under row-level security. It asks GitLab which token can list the branches of the project, because that needs the same access as a clone. With no match, ctxpipe reads the repository with no credential, as before.
3. **Each reader asks just before its read.** No workflow step returns the token, because OpenWorkflow stores each step result.
   - Codesearch gets it in the `plainGit` field of the request, as the GitHub token in `githubToken`. Git gets it through a credential helper for the one host. Codesearch refuses a token with a URL that is not HTTPS.
   - The backend copy of the source tree, the tip read of a re-ingestion, and the hourly tip check use the same helper in the environment of the one git command.
   - The ingest sandbox never gets it. Agent Vault adds the header, only on `info/refs` and `git-upload-pack` of the source repository, and only while the shard clones. The rule comes from the checked URL with its scheme, because Agent Vault does not check the scheme: `http://gitlab.com:443` gets no token. The rule goes away before an agent starts, as for each plain git source.
4. **The token is not a run token.** `workspace_sandbox_git_tokens` holds tokens that ctxpipe mints at GitHub and revokes there. ctxpipe mints no GitLab token, and the sweep would send it to the revoke endpoint of GitHub.
5. **A 401 marks the connection revoked** (compare-and-set on the ciphertext). ctxpipe then uses it no more, until a reconnect. A connect also starts the ingestion of each gitlab.com repository of the organization whose last ingestion failed.
6. **The fetch URL of a gitlab.com repository ends with `.git`.** GitLab answers the other form with a 301, ctxpipe follows no redirect, and it stores each URL with no `.git`.
7. **Webhook:** each connection has its own URL, `/api/v1/webhook/gitlab/:connectionId`. ctxpipe verifies `webhook-signature` on the raw body: HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>` with the decoded [signing token](https://docs.gitlab.com/user/project/integrations/webhooks/), at most five minutes old. It refuses the plain `X-Gitlab-Token`. GitLab makes one signing token for each webhook, and group webhooks need Premium or Ultimate, so a connection keeps the newest 50 signing tokens. GitLab allows [100 webhooks for each project and 50 for each group](https://docs.gitlab.com/user/gitlab_com/#webhooks). A push to the default branch starts the ingestion of the repository of that organization, also while the token is revoked: the ingestion then fails, and the reconnect starts it again. The body limit is 1 MiB, because ctxpipe can hash the body one time for each signing token. The hourly tip check finds the push that a refused delivery had.
8. **Limits of gitlab.com** ([rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/)): 429 with `Retry-After`. The client waits for it, at most 30 seconds in all.

9. **The mirror is a Workspace source of the provider `gitlab`** (`sources/gitlab/<name>.md`, [ADR-050](ADR-050-workspace-sources-config-file.md)): at most 50 `projects` and 20 `groups`. It does not link the code: that stays a plain git source. The files are `gitlab/merge-requests/<project>/<iid>.md`, `gitlab/issues/<project>/<iid>.md` and `gitlab/epics/<group>/-/<iid>.md`. No group or project can have the name `-`, so the folder of a group never holds the one of its subgroup. Paths are in lowercase, because GitLab ignores the case.
10. **One request gives a page of items with all that their files show**, through the [GraphQL API](https://docs.gitlab.com/api/graphql/). REST needs one request more for each of the comments, the approvals and the changed files of an item. GitLab allows a [complexity of 250](https://docs.gitlab.com/api/graphql/#limits) for a query with a token. The largest query of ctxpipe is below 100. A project or a group gives its 200 items that changed last, each with its 50 newest comments.
11. **Left out:** merge requests that are not merged, confidential issues and epics, internal notes, job logs, snippets, diffs and uploads. The query asks for no confidential item, and the reader drops one that comes. Only display names. An email address in a text becomes `[email address]`.
12. **An event updates one file.** The sync reads the item again and does not trust the event. An item that GitLab gives no more loses its file. GitLab sends no epic event to a project webhook, so the daily sync updates the epics.
13. **The graph is the one of GitHub:** a merge request is a `PullRequest`, an issue or an epic is an `Issue`. The reference keys are `gl:<project>!<iid>`, `gl:<project>#<iid>` and `gl:<group>&<iid>`. `!12` and `#12` count only in a GitLab file, for its own project. The changed files of a merge request match the packages of a plain git source with the same URL.
14. **No raise of the projection version.** The keys of a file are a part of its stored rows, and a file that did not change keeps its rows. A raise of `KNOWLEDGE_PROJECTION_CODE_VERSION` would rebuild each Workspace of each organization. Not one of them has a GitLab item, so the new keys can match nothing there. In its place, the variant of a file version ([ADR-071](ADR-071-knowledge-plane-branches.md), decision 2) holds whether the Workspace has a GitLab source. The commit that adds the first one starts a full rebuild of that one Workspace, as each change of `sources/` does ([ADR-067](ADR-067-knowledge-projection-applies-git-diff.md), decision 4), and that rebuild writes the keys. It parses each file again and takes the vectors of unchanged text from the store.

## Alternatives not taken

- **A connection id in the plain git source file:** more exact with many connections, but a public repository would need a second form of the file, and a private one an edit of its file after each change of the connection.
- **The GitLab source links the code too:** one file for the code and the mirror. A source file links one repository, and a mirror source selects many projects, so the rules of linking would change for one provider.
- **Self-managed GitLab:** the host is a value that a user types, so the token would go to a new egress target. The check of a plain git host allows each public host, which is correct only with no credential. It is a follow-up.
- **OAuth app:** it needs an app and a secret for each deployment.

## Consequences

- `file_history` does not show GitLab merge requests: it reads the pull requests of GitHub.
- The MCP text of the GitLab folders (`FOLDER_KINDS`) waits for the owner's approval of a paid run. Search finds the files without it.
- The mirror does not follow a renamed project: GraphQL gives no project for the old path. The source then shows the path that it cannot read.
- A connection gives each Workspace of the organization the reach of its token, as the GitHub App installation does.
- Each read of a gitlab.com repository costs one API request for each connection until one matches.
- A source with an `http://` URL or another port never gets the token.
- A renamed or moved project: git still reads the old path, and the API answers with a 301 to the numeric id. The token check follows it one time, only on `gitlab.com`. A push event has the new path, so only the hourly check finds the push until a person changes the URL in the source file.
- The connector is `available` in the catalog, because the owner evaluates it in a preview before the merge. Then the live proof is a condition of the merge. GitLab's docs do not say that `/personal_access_tokens/self` answers for a group or project token. The live proof must use a group token.
- No env, Terraform, Compose or CDK change.
