---
"@ctxpipe/aws-cdk": minor
---

feature: **AWS CDK:** `CtxPipe` runs each chat conversation and each ingestion shard in a Nitro isolated ECS task of its own, and Agent Vault adds the credentials to its requests. At rest, this costs about $94 a month in us-east-1; `agentPoolSize: 0` lowers it to about $14, but each session then waits longer for its start.
