# ctxpipe for Claude

Knowledge management for your software factory. ctxpipe pulls your
organization's knowledge from every tool into one git repository that you own,
distills your code into knowledge files, links it all, and serves the exact
lines to Claude over MCP.

This plugin connects Claude to the hosted ctxpipe MCP server. Its skill,
`ctxpipe-context`, teaches Claude when to search that knowledge, open the
hits, and follow their links. It works in
Claude Code, Cowork, and Claude in Slack.

## Sign-in and organizations

The first time Claude uses a ctxpipe tool, it asks you to sign in to ctxpipe.
On the consent page, tick the organizations that Claude may read. Each tool
call names one of them. You can change the set at any time on the Connected
apps page in ctxpipe, with no new sign-in. A removed membership or an unticked
organization denies the next call.

Signing out of ctxpipe in the browser does not disconnect Claude. To end its
access, disconnect ctxpipe in Claude or on the Connected apps page.

## Tools

The eight tools are read-only. Claude does the reasoning, and ctxpipe returns
facts with refs that Claude can cite.

| Tool | Job |
| -- | -- |
| `list_workspaces` | List the organizations and Workspaces you can read. |
| `search_knowledge` | Search issues, pull requests, chat threads, docs and decisions. Each hit has a ref, the full passages that match, and its linked items. |
| `follow_links` | From an issue, a pull request, a thread or a doc, find what it links to and what links to it. |
| `file_history` | Find why a file is the way it is: the pull requests that changed it, merged or dropped, with their reasons and linked items. |
| `search_code` | Search the code of your linked repositories (literal, regex, or structural). |
| `find_symbol` | Find definitions, references, callers, and callees. |
| `list_files` | List a folder of a Workspace repository or a linked repository. |
| `read_file` | Open up to 8 knowledge units or repository files by ref, each with its linked items. |

## Data

The tools return only context that the ticked organizations already hold. They
do not change your source systems, and they write no data. That context can
hold the names of people, for example the authors of issues, pull requests, and
chat threads. Membership and the ticked organizations are checked on every
call.

The plugin sends data only to the hosted ctxpipe MCP server. To rank results,
`search_knowledge` and `follow_links` send the query text to an embedding model.
They also send the query, and the title, passages, dates, status, and source
type of each document that they rank, to a ranking model. These calls go
through OpenRouter, only to endpoints with zero data retention. ctxpipe keeps the traces
and logs of each call for 30 days, and they can hold the query text. The skill
makes no other requests.

## Links

- [Set up the plugin](https://docs.ctxpipe.ai/docs/mcp/claude-plugin)
- [ctxpipe docs](https://docs.ctxpipe.ai)
- [Connected apps](https://docs.ctxpipe.ai/docs/mcp/connected-apps)
- [Data and privacy](https://docs.ctxpipe.ai/docs/resources/data-processing)
- [Privacy policy](https://ctxpipe.ai/privacy)
- [Source code and issues](https://github.com/ctxpipe-ai/ctxpipe/tree/main/plugins/ctxpipe)
