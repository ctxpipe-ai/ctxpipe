---
"@ctxpipe/aws-cdk": patch
---

improvement: The worker no longer asks Postgres each second for OpenWorkflow schedules. ctxpipe has no such schedule. An idle worker now sends about 1.4 transactions a second, not 2.4.
