---
"@ctxpipe/aws-cdk": patch
---

improvement: **Connectors:** ctxpipe uses a connection only for a Workspace whose repository the GitHub App can read, and other Workspaces show the source as **Out of access**. A large sync of Buildkite, PagerDuty or Plain continues in a later sync, and the source shows that it is not complete.
