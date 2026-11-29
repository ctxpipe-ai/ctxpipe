---
"@ctxpipe/aws-cdk": patch
---

improvement: The MCP read tools accept a call that a client sends before it loads the tool schema. A call without `org` uses the only organization of the connection, `excludeRepositories` and `mode` have defaults, the tools accept common aliases such as `path` for `ref`, and an error states the corrected call.
