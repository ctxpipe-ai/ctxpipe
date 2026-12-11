---
"@ctxpipe/aws-cdk": minor
---

improvement!: **Knowledge plane:** The old knowledge stack is removed: the Neptune cluster on AWS CDK, the FalkorDB service on Docker Compose, the Postgres knowledge chunk tables, and the `GRAPH_DB_*` settings. ClickHouse holds all knowledge content, and there is no fallback. On the deploy, CloudFormation deletes the Neptune cluster, and AWS keeps a final snapshot. Delete the snapshot when you do not need it. The `orgSlug` prop has no effect, and you can remove it.
