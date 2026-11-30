---
"ctxpipe": minor
---

feature: `ctxpipe aws verify` proves that an AWS deploy works. It checks the stack status, the desired count of each ECS service, the sandbox host and the knowledge store, the SES identity of the admin address when SES is in the sandbox, and the target checks of `ctxpipe/checks` (with `--api-key-env`, also an MCP read). It ends with the next steps for the person. It needs only the stack name and the region, and it makes read calls only.
