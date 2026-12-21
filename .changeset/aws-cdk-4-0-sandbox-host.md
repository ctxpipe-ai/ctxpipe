---
"@ctxpipe/aws-cdk": minor
---

feature: **AWS CDK:** `CtxPipe` adds a sandbox host: one Graviton EC2 instance that runs the chat and ingestion sandboxes in Docker. It is on by default. `sandboxHost: { enabled: false }` turns it off, and chat is then off. The `size` of the stack selects `t4g.medium`, `t4g.large` or `t4g.xlarge` (about $28, $54 or $107 a month in us-east-1). Docker runs over mutual TLS, and `sandboxHostAlarms` watches the Docker disk and memory. Agent Vault on the host adds the credentials to the requests of each sandbox. `sandboxHost.agentVaultNetworkAllowlist` lets Agent Vault reach a private git server. Docker Compose adds the `dind`, `chat-sandbox-image` and `agent-vault` services.
