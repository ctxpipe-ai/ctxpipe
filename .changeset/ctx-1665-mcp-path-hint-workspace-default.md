---
"@ctxpipe/aws-cdk": patch
---

improvement!: MCP tools point a repository path to the code tools, and each data request requires a Workspace (CTX-1665). An empty `search_knowledge` result with `pathPrefix`, and a `list_files` call with no `repository` that finds no folder, now name the tools for a linked repository. When `workspace` is missing, `read_file`, `list_files` and `get_related` use the only Workspace of the org; with more than one Workspace, the call fails and names the valid slugs. Breaking: `read_file` no longer reads a `<handle>:<path>` ref without a Workspace, so a client in an org with more than one Workspace must send `workspace`. A ref to a repository that the Workspace does not link is now a `repository_not_found` error that names the linked repositories; before, `read_file` read it as a unit path.
