---
"@ctxpipe/aws-cdk": minor
---

feature!: **MCP:** The MCP server at `/mcp` has read tools in place of `ctx_advisor`: `search_knowledge`, `read_file`, `follow_links`, `list_workspaces`, `list_files`, `search_code` and `find_symbol`. The server instructions teach one loop, "ask, open, follow": search with a short question, open the hits with `read_file`, and follow their linked items. An OAuth grant holds a set of organizations, which the user changes on the Connected apps page. The scopes are `ctxpipe:read` and `ctxpipe:write`. Breaking: `ctx_advisor` is removed, and the server ignores the `?orgSlug=` URL parameter. A call names its organization with the `org` argument, and can omit it when the connection reads only one organization. In the canary builds, `follow_links` was `get_related`. There is no alias.
