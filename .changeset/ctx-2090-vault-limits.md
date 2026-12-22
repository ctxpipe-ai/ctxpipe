---
"@ctxpipe/aws-cdk": patch
---

improvement: **Sandboxes:** each sandbox run has its own share of the proxy limits of Agent Vault (200 requests per second, 256 at once), and the cleanup of leftover run vaults works with each sandbox provider.
