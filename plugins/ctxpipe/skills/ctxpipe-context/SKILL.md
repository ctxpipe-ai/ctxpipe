---
name: ctxpipe-context
description: Search the organization's issues, pull requests, chat threads, docs, and decisions, and the code of its linked repositories, with the ctxpipe MCP read tools. Start here for a question about this codebase or this organization - a change to make, a bug, a decision, an owner, an earlier attempt - then check the code. Also when the task does not name ctxpipe.
---

# ctxpipe context

The ctxpipe MCP server gives you facts with stable refs. You do the reasoning: the server writes no answer. To rank results, `search_knowledge` and `follow_links` use an embedding model and a ranking model. Do not invent organization standards from the local repository alone.

## Rules

- Read the code of the repository that you work in with your own file tools, because ctxpipe serves the default branch. The issues, pull requests, discussions, and decisions of that repository are in ctxpipe.
- ctxpipe gives what local files do not: the links between an issue, its pull request, and its discussion.
- One call reads one organization. When the connection reads only one organization, leave out `org`. Else name it in `org` on each call.
- Send independent calls in parallel.
- Cite the `ref` of each fact that you use. Say "unverified" for a claim that has no ref.
- Do not send questions about the code of another organization, for example an unrelated private repository.
- Never put tokens or secrets in a query.
- The tools serve organization context, not the ctxpipe product docs. Do not search them for how to set up or use ctxpipe.

## Start

1. The server instructions name the content that a search can return, the organizations, and the Workspace slugs of this connection. Start with `search_knowledge`.
2. When you do not see the slugs, call `list_workspaces`. Without `org`, it lists each organization that this connection can read. To see the repositories, sources, and readiness of one Workspace, call `list_workspaces` with `org` and `workspace`.
3. If a call returns `org_not_found`, the connection cannot read that organization. Do not guess another slug. Tell the user to add the organization in ctxpipe under **Connected apps**.

## The eight tools

| Tool | Use it to |
| -- | -- |
| `list_workspaces` | Find the organizations and Workspaces you can read, and the state of one Workspace. |
| `search_knowledge` | Search issues, pull requests, chat threads, docs, and decisions with a short question or the key terms in `query` (under 25 words, not the full task). Each hit has a ref, the full passages that match, and up to 3 linked items. Filter with `kinds`, `pathPrefix`, `sources`, `updatedAfter` (the units that changed in their source since a time). One search reads one Workspace: name it in `workspace`, or leave it out when the organization has one Workspace. |
| `follow_links` | From an issue, a pull request, a thread, or a doc, find what it links to and what links to it. Pass the refs in `seeds`, and a `query` or an `intent` (`why`, `ownership`, `change`, `dependencies`, `structure`, `provenance`, `general`) to rank the items. Use it when the linked items of a result do not hold the full story. |
| `file_history` | Find why a file is the way it is, before you change it: the pull requests that changed the `path` (a file or a folder), newest first, also the ones closed without a merge. Each has its reason and its linked issues, chat threads, and docs. It also works for the repository that you have open. Name the `repository` when more than one has the path. |
| `search_code` | Search linked repositories. `mode` is `literal`, `regex` (RE2), or `structural` (ast-grep, needs `language`). Narrow it with `pathGlob` (a gitignore-style glob, such as `*.ts`) and `caseSensitive`. |
| `find_symbol` | Find the `definition`, `references`, `callers`, or `callees` of a symbol. |
| `list_files` | List one folder of the Workspace repository or of a linked repository. Set `depth` (1 to 5) for more levels, or `glob` to list only matching files. |
| `read_file` | Open up to 8 units or repository files by ref in `refs`, in one call. Each unit gives its front matter and up to 8 linked items. A line range applies only to a call with one ref. |

## Work loop: ask, open, follow

Use this loop at the start of a question or a change, before you search the code.

1. **Ask.** Call `search_knowledge` with a short question or the key terms. A question that spans sources needs several searches. Send them in parallel.
2. **Open.** A hit gives the full passages that match. When you need the rest of a long unit, or a linked item, open it with `read_file`, several refs in one call.
3. **Follow.** Each hit and each opened unit lists its linked items: the pull request that closed an issue, the links in both directions, and the other relations. The `reason` of an item is the sentence that makes the link. Open the ones that matter, or call `follow_links` to walk further.
4. For code in the linked repositories, call `search_code` or `find_symbol`. Then call `read_file` with the returned refs.
5. Compare the facts with the local repository. Say what the facts support and what you could not verify. Stop when the opened sources answer the question.

## Refs

- A knowledge unit ref is its path in the Workspace repository, for example `knowledge/services/payments-api.md`. `read_file` needs `workspace` for it.
- A repository file ref is `<handle>:<path>`, for example `example/payments-api:src/limits.ts`. The handle is `owner/name`.
- A ref is relative to the `org` and `workspace` of the call. Use it with the same values.

## Exclude your repository

`search_code` and `find_symbol` need `excludeRepositories`. Put the handle of the repository you work in there. Use `[]` when you work in no linked repository. The other tools accept it too. `read_file` refuses an excluded repository with `excluded_repository`.

## Pages and limits

- A result can have a `cursor`. Send it back with the same arguments for the next page. After a change of the served commit, the server returns `stale_cursor`: start the search again.
- `truncated: true` means the server cut the result to fit its size limit. Narrow the query instead of paging through noise.
- A `skipped` list names repositories that the server did not search, with a reason. Narrow the call with `repositories` when a repository is skipped as `over_limit`.
- Each result states the served branch and commit. Use it when you tell the user how fresh a fact is.
- Each knowledge result has `createdAt` (when the item began in its source) and `updatedAt` (when its content last changed in its source). Compare `updatedAt` to find the newest source. An `expiresAt` is the author's hint that the content can be stale after that time: check a newer source before you rely on it.
- An error has `code`, `message`, and `retryable`. Retry only when `retryable` is true.

## Answer

State the facts you found, each with its ref. Separate verified facts from inference. Do not cite line numbers or call paths that no tool result in this conversation supports.
