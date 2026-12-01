---
"@ctxpipe/aws-cdk": patch
---

fix: Migrate runs again when the knowledge store gets a new, empty data volume, so that it makes the ClickHouse tables and users on it. Before, the services then found no tables until the next change of the migrate task.
