---
---

The example app `aws-cdk-self-host` gets a release test. The test deploys npm `latest` of `@ctxpipe/aws-cdk` to AWS, seeds it, and upgrades the same stack to npm `canary`. Then it makes a Workspace, waits for its knowledge projection, asks fixed questions over MCP, and signs up a new user and runs a chat turn. It always tears down, and then it sweeps the account for leftovers (CTX-1746).
