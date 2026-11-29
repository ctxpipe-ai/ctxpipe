---
"@ctxpipe/aws-cdk": patch
---

fix: Knowledge search term weights count only the chunks of the current tree, so a cleanup or a merge in ClickHouse does not change the ranking. Each file version and tree row now keeps its chunk count. The projection version 16 rebuilds the knowledge plane of each Workspace on its next run.
