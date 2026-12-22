---
"@ctxpipe/aws-cdk": minor
---

feature: **AWS CDK:** `CtxPipe` runs each chat conversation and each ingestion shard in an ECS task of its own, in a Nitro isolated sandbox with its own kernel. The stack has no Docker host. Agent Vault runs as a Fargate task and adds the credentials to the requests of each sandbox. The sandboxes are always on. At rest, one `m8g.large` instance costs about $73 a month and Agent Vault about $14 a month, in us-east-1. `agentPoolSize` sets the number of started tasks that wait for a session (default 1); with 0, no instance runs at rest, and each session waits longer for its start. `agentVaultNetworkAllowlist` lets Agent Vault reach a private git server. ctxpipe tested the sandboxes in `us-east-1` and `us-west-2`; AWS decides which other Regions have them. The package needs `aws-cdk-lib` 2.278.0 or later. Docker Compose adds the `dind`, `chat-sandbox-image` and `agent-vault` services.
