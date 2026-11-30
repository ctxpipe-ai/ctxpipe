---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP read tools (CTX-1665). `search_code` reads a literal query as exact text and a regex query as one RE2 expression. A `list_files` glob matches at any depth. A repository argument, and the part of a `read_file` ref before the `:`, accept the repository name alone when exactly one repository that the Workspace links has that name; two give `ambiguous_repository` with both handles. `read_file` gives the state of a pull request in `frontMatter.state`: `open`, `merged`, or `closed`. When the `kinds` or `sources` filter of `search_knowledge` removes each hit, the result names the kinds and sources that the query matches.
