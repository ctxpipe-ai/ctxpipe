---
"@ctxpipe/aws-cdk": minor
---

feature: **MCP:** Each result of `search_knowledge` and `follow_links` gives the times of the item in its source, and so does the front matter of `read_file`. The times are `createdAt`, `updatedAt` (the last change of its content), and `expiresAt` (when the author sets one). The `updatedAfter` filter uses `updatedAt`, so a format change of a mirror does not make each file look new. Each relation shows its own `validFrom` and `validTo`.
