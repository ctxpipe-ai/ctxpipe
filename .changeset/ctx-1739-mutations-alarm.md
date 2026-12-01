---
"@ctxpipe/aws-cdk": minor
---

feature: `knowledgeStoreAlarms` has a second alarm: a ClickHouse mutation has been pending for an hour or more (ADR-066). The knowledge store host publishes the metric `ctxpipe/KnowledgeStore` `MutationsPendingOldestSeconds` each minute. Like the status check alarm, it has no actions.
