---
"@ctxpipe/aws-cdk": patch
---

fix: Knowledge search term weights count only the chunks of the current tree, so a cleanup or a merge in ClickHouse does not change the ranking.
