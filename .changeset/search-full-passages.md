---
"@ctxpipe/aws-cdk": minor
---

improvement: **MCP:** Each hit of `search_knowledge` gives the full passages that match, not a preview of 300 characters, so an agent can answer from one call. A short comment that matches also shows the start of its issue or pull request. The field `text` replaces `snippet`, `lines` replaces `startLine` and `endLine`, the times are days, and `source` is removed.
