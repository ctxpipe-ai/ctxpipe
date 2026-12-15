---
"@ctxpipe/aws-cdk": patch
---

feature: The operator console reads where MCP queries come from in the view `console_read.mcp_query_places`: the count of successful queries of Workspace content for each hour and place, with no user, no organization and no query text. Each backend task writes its counts at most once a minute. Only hosted production writes them; a self-hosted deployment has an empty view.
