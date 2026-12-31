---
"@ctxpipe/aws-cdk": patch
---

improvement: **Security:** Postgres now applies row-level security for each organization to the job history too. The first migrate takes a short exclusive lock on the two job tables; when it cannot get the lock in 30 seconds, or when an open job names no organization, it stops with a message, and you can run it again.
