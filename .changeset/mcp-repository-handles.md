---
"@ctxpipe/aws-cdk": patch
---

fix: **MCP:** `search_code`, `find_symbol`, `list_files` and `read_file` read only the repositories that the Workspace links, also when the path of one repository is the host and the name of another. The path of such a repository now starts with its host in results.
