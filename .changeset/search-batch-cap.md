---
"@ctxpipe/aws-cdk": patch
---

fix: A search or a document read with thousands of linked pages now runs at most 4 ClickHouse queries at once. Before, it started all its queries at the same time, and each query could use the full memory limit of a search.
