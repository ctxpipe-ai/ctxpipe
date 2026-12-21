---
"ctxpipe": patch
---

improvement!: **MCP:** `ctxpipe init` and `ctxpipe mcp add` write the generic `/mcp` URL without the `?orgSlug=` query, because the server ignores that query. A tool call selects its organization with the argument `org` when the connection reads more than one organization. Run `ctxpipe mcp add` again to remove the query from an MCP config that an older CLI wrote.
