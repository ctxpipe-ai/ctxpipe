---
"@ctxpipe/aws-cdk": patch
---

improvement: **Security:** Postgres now applies row-level security for each organization to the job history too. The first migrate takes a short exclusive lock on the two job tables; when it cannot get the lock in 30 seconds, it stops, and you can run it again.
