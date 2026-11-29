---
"@ctxpipe/aws-cdk": patch
---

improvement!: MCP search tools: `search_code` and `search_knowledge` give compact results (CTX-1665). The served branch and SHA are in one top-level `served` list (one entry for each repository or Workspace with a result), not on each file or hit. A snippet is the text around the match. A knowledge hit always has `claims` (null when the unit has none). The default pages are smaller: 5 knowledge hits, and 8 code files with 2 matches each. A client that reads `served` of a hit or a file must read the top-level `served` list.
