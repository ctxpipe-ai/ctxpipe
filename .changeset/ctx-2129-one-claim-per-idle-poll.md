---
"@ctxpipe/aws-cdk": patch
---

improvement: An idle worker sends one claim query to Postgres for each poll, not one for each workflow slot. The poll interval does not change. A run that arrives just after an empty claim starts at the next poll, at most about 1 second later.
