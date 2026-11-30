---
"@ctxpipe/aws-cdk": patch
---

improvement: MCP `read_file` and `search_knowledge` give the state of a pull request: `open`, `merged`, or `closed` (closed without a merge). `read_file` takes it from the front matter of the file. A `search_knowledge` hit takes it from the source type of the knowledge plane, which now has `closed-pr`. The projection code version is 16, so each Workspace gets a full rebuild of the knowledge plane on its next run.
