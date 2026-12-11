---
"@ctxpipe/aws-cdk": patch
---

fix: A search whose best hits link to a hub page with thousands of links returns its results again. Before, the read of the linked pages failed with `internal`, because the list of linked pages was too large for one ClickHouse query parameter.
