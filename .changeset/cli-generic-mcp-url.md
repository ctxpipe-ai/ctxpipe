---
"ctxpipe": patch
---

improvement!: **MCP:** `ctxpipe init` and `ctxpipe mcp add` write the generic `/mcp` URL without the `?orgSlug=` query, because the server ignores that query and each tool call names its organization with the argument `org`. Run `ctxpipe mcp add` again to remove the query from an MCP config that an older CLI wrote.
