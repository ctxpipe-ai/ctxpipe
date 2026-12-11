---
"@ctxpipe/aws-cdk": minor
---

feature: **MCP:** Each tool call reads one Workspace. With no `workspace` argument, a tool uses the only Workspace of the organization. In an organization with more than one Workspace, the call fails and names the valid slugs. The code tools read only the repositories that the Workspace links: `search_code`, `find_symbol`, and `read_file` with a repository ref. A repository argument accepts the repository name alone. `search_code` reads a literal query as exact text and a regex query as one RE2 expression.
