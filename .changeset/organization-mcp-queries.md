---
"@ctxpipe/aws-cdk": patch
---

feature: The operator console reads how many MCP queries each organization makes, in the view `console_read.organization_queries`. It is the count of successful queries of Workspace content for each organization and hour. It holds no user, no place and no query text. Each backend task writes its counts at most once a minute, and the rows stay for 35 days. Only hosted production writes them; a self-hosted deployment has an empty view.
