---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP tools point a repository path to the code tools, and default to the only Workspace (CTX-1665). An empty `search_knowledge` result with `pathPrefix`, and a `list_files` call with no `repository` that finds no folder, now name the tools for a linked repository. `read_file`, `list_files` and `get_related` use the only Workspace of the org when `workspace` is missing.
