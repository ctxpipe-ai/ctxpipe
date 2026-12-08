# ctxpipe Claude plugin

Knowledge management for your software factory. ctxpipe pulls your
organization's knowledge from every tool into one git repository that you own,
distills your code into knowledge files, links it all, and serves the exact
lines to every agent over MCP.

This plugin connects Claude to the hosted ctxpipe MCP
(`https://app.ctxpipe.ai/mcp`). Its skill teaches Claude when to search that
knowledge, open the hits, and follow their links. The same package works in
Claude Code, Cowork, and Claude Tag in Slack.

The source of this plugin is `plugins/ctxpipe` in
[ctxpipe-ai/ctxpipe](https://github.com/ctxpipe-ai/ctxpipe/tree/main/plugins/ctxpipe).
[ctxpipe-ai/claude-plugin](https://github.com/ctxpipe-ai/claude-plugin) is a
read-only copy for the Claude plugin directory. Open issues and pull requests
in ctxpipe-ai/ctxpipe.

The plugin declares the remote server and the `ctxpipe-context` skill. It does
**not** skip OAuth. The first use signs the caller into ctxpipe and creates an
OAuth grant with a set of organizations:

- consent lists your organizations; the active one is ticked and you can tick
  more (at least one)
- each tool call names one organization in `org`; one session can use several
- a removed membership or an unticked organization denies the next call, with
  no reconnect

Change the set in **Connected apps** in ctxpipe settings (`/.auth/account/connected-apps`).
The `/mcp` URL has no `orgSlug`. The server ignores `?orgSlug=`, so old
configurations do not fail. Do not put tokens in the query string.

Claude requests `offline_access`, so browser sign-out does not disconnect the
installed plugin. Revoke or disconnect the Claude MCP connection to remove its
access.

## Tools and skill

Version 0.2.0 replaces the `ctx_advisor` tool and the `ctx-advisor` skill with
seven read-only tools. Claude does the reasoning and ctxpipe returns facts with
refs it can cite:

| Tool | Job |
| -- | -- |
| `list_workspaces` | List the organizations and Workspaces you can read. |
| `search_knowledge` | Search issues, pull requests, chat threads, docs and decisions. Each hit is a preview with a ref and its linked items. |
| `follow_links` | From an issue, a pull request, a thread or a doc, find what it links to and what links to it. |
| `search_code` | Search linked repositories (literal, regex, or structural). |
| `find_symbol` | Find definitions, references, callers, and callees. |
| `list_files` | List a folder of a Workspace repository or a linked repository. |
| `read_file` | Open up to 8 units or repository files by ref, each with its linked items. |

A client can also open one ref as the resource `ctxpipe://{org}/{workspace}/{+ref}`.

Version 0.3.0 renames `get_related` to `follow_links`. The `ctxpipe-context`
skill teaches Claude the loop "ask, open, follow": search with a short
question, open the hits that it relies on, and follow their linked items. It
also teaches Claude to send independent calls in parallel, and not to search
the repository it works in. A client that calls `ctx_advisor` fails after
the upgrade: update the plugin and use the tools above.

## Claude Code

```text
/plugin marketplace add ctxpipe-ai/ctxpipe
/plugin install ctxpipe@ctxpipe
```

Then open `/mcp`, connect **ctxpipe**, and complete the ctxpipe OAuth prompt. Follow
[`SETUP.md`](./SETUP.md) to verify `list_workspaces`, not merely the redirect.

Self-host: copy this folder and change `.mcp.json` to your public `/mcp` origin.

## Claude Tag (Slack channels)

A custom MCP URL pasted into claude.ai does **not** apply in `@Claude`
channels. Attach this plugin to the Access bundle, then add an **MCP
Connector** credential for `app.ctxpipe.ai` (or your self-host host). The owner
signs in once and ticks the ctxpipe organizations the channel agent may use.
Claude Tag requires this admin connection; the plugin removes URL entry, not
the connection and consent boundary.

Start a **new** thread after attaching the plugin. Existing threads keep the tool set they started with.

```text
@Claude search ctxpipe knowledge. What standards apply before we change this auth flow?
```

Team/Enterprise owners can upload a ZIP of this folder or vendor it into a
private marketplace repo. Public GitHub sync is not a shortcut for org
marketplaces; copy the files.

## Community directory

Direct marketplace installation works from ctxpipe-ai/ctxpipe. Public discovery
requires a separate submission to Anthropic's community Plugin Directory:

- `https://claude.ai/admin-settings/directory/submissions/plugins/new`

The directory tracks the read-only mirror
[ctxpipe-ai/claude-plugin](https://github.com/ctxpipe-ai/claude-plugin), not
ctxpipe-ai/ctxpipe. The directory refuses a repository whose archive is larger
than 50 MiB, and the archive of ctxpipe-ai/ctxpipe is larger. On each push to
`main` of ctxpipe-ai/ctxpipe, the deploy job `plugin_mirror` runs `scripts/ci/sync-plugin-mirror.mjs`.
The script copies `plugins/ctxpipe` and the repository `LICENSE` to the root of
the mirror, and writes a commit only when the plugin changed. Submit the mirror
with no plugin path. Change the plugin in ctxpipe-ai/ctxpipe, never in the
mirror.

The submission is an account-owner action, not something ctxpipe-ai/ctxpipe can
perform during build or deployment.

## Permissions and data

The read tools return context already available to the ticked ctxpipe
organizations. They do not change connected source systems, and they write no
data. That context can hold the names of people, for example the authors of
issues, pull requests, and chat threads. Membership in the organization and the
grant set are checked on every call.

The plugin sends data only to the ctxpipe MCP at `https://app.ctxpipe.ai/mcp`.
ctxpipe keeps the traces and logs of each call for 30 days; they can hold the
query text. The skill fetches only one other site: for a question about ctxpipe
itself, Claude reads the public docs on `https://docs.ctxpipe.ai`, first
`llms.txt` and then the page that matches. These requests send no organization
data.

See [Data processing](https://docs.ctxpipe.ai/docs/resources/data-processing).

## claude.ai custom connector

If you only need web/Desktop/mobile chat, the same plugin-bundled remote MCP is
the preferred path. Manual custom connectors remain supported as a fallback:

`https://app.ctxpipe.ai/mcp`

Older configurations that add `?orgSlug=your-org` keep working: the server
ignores the parameter.

## What this is not

- Not a Cursor, Codex, or CodeRabbit marketplace listing.
- Not a Claude Desktop MCPB extension. Hosted ctxpipe is a remote MCP.
- Not a replacement for `npx ctxpipe init` on machines that already use repo or user MCP config.

To connect other agent clients, see
[Connect your agent](https://docs.ctxpipe.ai/docs/mcp/mcp-docs).
