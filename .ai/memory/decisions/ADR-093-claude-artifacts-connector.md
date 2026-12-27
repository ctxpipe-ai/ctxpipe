# ADR-093: Claude artifacts connector, only artifacts shared with the organization

**Status:** Proposed (not proven against a live Claude organization) | **Date:** 2026-12-27 | **Tags:** connectors, claude, git, workspace-sources, security

## Context

[CTX-2304](https://linear.app/ctxpipe/issue/CTX-2304) asks for the Claude artifacts of an organization as a source: design options, investigations, runbooks, and pull request walkthroughs. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)) with a pasted key and no webhook, as Plain does ([ADR-059](ADR-059-plain-connector-sources-only.md)).

Facts that set the design, from the documentation of Anthropic (December 2026):

- Only the [Compliance API](https://platform.claude.com/docs/en/manage-claude/compliance-api) returns the content of artifacts. The content endpoints serve Claude Enterprise data only.
- The [list and the two content endpoints](https://platform.claude.com/docs/en/api/compliance/apps/code/artifacts) need the scope `read:compliance_user_data`. The only other scope that works is `read:org_audit`, which reads more ([errors](https://platform.claude.com/docs/en/manage-claude/compliance-errors#insufficient-scope-user-data), [key scopes](https://platform.claude.com/docs/en/manage-claude/enterprise-admin-api-key-scopes)). A key with this scope [can read each chat, file, project, and session](https://platform.claude.com/docs/en/manage-claude/compliance-api-access#set-up-the-compliance-api) of the organizations that it covers.
- Only a `403` answer [names the scopes of a key](https://platform.claude.com/docs/en/manage-claude/compliance-api-access#check-your-key-s-scopes). The scopes cannot change after the key is made.
- A key covers one organization, or each organization below the parent when an owner makes it at admin.claude.com ([setup](https://platform.claude.com/docs/en/manage-claude/compliance-api-access#which-key-do-you-need)).
- An artifact has a `read_mode`: `owner`, `users`, `org`, or `public`. A move of a folder can change it with no change of `updated_at`, so [the docs advise](https://platform.claude.com/docs/en/api/compliance/apps/code/artifacts) a full list with no time filter.
- `published_version_id` is the version that a colleague sees. A Doc and a Sheet have no version. The `content` endpoint gives the latest version, which can be one that the owner did not publish.
- The list gives the user id and the email address of the owner, but no display name, no name of the organization, and no link to the artifact.
- All `/v1/compliance/*` requests of a parent organization share [600 requests each minute](https://platform.claude.com/docs/en/manage-claude/compliance-errors#429-too-many-requests), with the audit tools of the customer.

## Decision

1. **The key is the main risk, so the client can do two things only:** list artifacts, and read the content of one artifact. It has no function for a chat, a file, a project, a session, a user, an organization, or a deletion. A test records each request of a sync and fails on another path. The host is fixed, and a redirect is an error. The key is encrypted on the connection.
2. **ctxpipe cannot refuse a key with a delete scope**, because a key that works does not show its scopes. A test call to another endpoint would break decision 1. The setup and the docs say what the key can read, and that a key with a delete scope must not be used. ctxpipe refuses the other kinds of keys by their prefix.
3. **Only `read_mode` `org`.** The function that parses the list drops each other artifact, so its name, id, and number go nowhere. An artifact that is not shared any more goes away in the next sync. Before each group of at most ten content reads, ctxpipe reads the same list page again and reads only what is still shared. No endpoint gives one artifact, and one list request for each artifact would double the requests.
4. **Scope:** a source names one Claude organization by its UUID, and optionally at most 50 artifacts. Without the list, it takes each shared artifact, at most 1,000. Above that, the source asks for a list.
5. **One folder for each artifact:** `claude/artifacts/<organization>/<artifact>/<title>.md`. The sources sync gives ownership by folder, so the flat path that CTX-2304 proposed cannot have two owners.
6. **An incomplete list fails the sync** and deletes nothing. If the key gives no artifact at all, shared or not, for the organization of a source, that is a wrong key and not an empty organization: the files stay, and the source goes out of access after three syncs. So the files also stay when an organization deletes its last artifact.
7. **Change:** the connection keeps the version and the blob id of each file that it wrote. ctxpipe reads the content again only when the title, the version, or the time is different, or when a Workspace does not have the file. The reads run one after the other, so the sync stays below the shared limit. After a rate limit that does not end, or five failed reads, the sync writes what it has, and the next sync continues.
8. **Content is untrusted.** HTML, Word, and Excel go through `ctxpipe-convert` ([ADR-066](ADR-066-knowledge-content-in-clickhouse.md), decision 6), which runs in its own process with limits for memory, CPU, and time. A pass before it removes scripts, styles, comments, and embedded data, and makes the labels of an SVG into paragraphs, because the converter skips an SVG. The converter itself does not change: a new version of it rebuilds each Workspace. `fflate` reads the outer ZIP in memory, with limits for the number of entries, the unpacked size, and the paths. The Markdown then gets the strictest policy of `customer-text.ts` (`full`): it removes email addresses, phone numbers, credentials, and URL queries. An image becomes its alternative text.
9. **Kinds:** a page, a Markdown file, a Doc, and a Sheet give their text. A version with many files gives its HTML and Markdown files. The docs do not describe the data files of Slides, Design, and Motion, so the file says how many files it leaves out.
10. **A page with scripts gets a line** that says that data from a script is not in the file. ctxpipe runs no page.
11. **Graph:** the kind is `Artifact`. The links in the text to pull requests, issues, and pages become edges through the shared resolver. An artifact has no key of its own, because the API gives no URL.
12. **A refused key** (`401`, `403`, or a `404` of the list) marks the connection revoked, with a compare and set on the ciphertext. If the Compliance API is off (`400`), the files stay and the source tells it after three syncs. A reconnect starts a sync at once. It refuses a key that gives no artifact for the organizations that the sources use.

## Differences from CTX-2304

1. The file does not name the owner, and the scope has the UUID of the organization, not its name. Both names are behind other endpoints.
2. ctxpipe cannot refuse a key with a delete scope.
3. The path has one folder for each artifact.

## Alternatives not taken

- **The endpoint that lists users, for the name of the owner:** it reads each member of the organization with their email address.
- **A read of public links:** the docs do not permit a server to read them, and a public link is not a choice to share with ctxpipe.

## Consequences

- **Freshness:** a change arrives in at most a day, or with **Sync now**.
- **Trust:** the customer gives ctxpipe a key that can read all chats. The limit is in the code of ctxpipe, not in the key.
- **Numbers:** a number of 9 to 15 digits in an artifact becomes `[phone removed]`. That is the known cost of the policy `full`.
- **Not confirmed on a live organization:** that `updated_at` changes with each edit of a Doc, the `400` answer when the API is off, and the MIME types of pages.
