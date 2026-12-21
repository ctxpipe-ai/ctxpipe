---
"@ctxpipe/aws-cdk": patch
---

fix: **Database:** The backend, worker and codesearch images trust the Amazon RDS CA bundle. Thus a database URL with `sslmode=verify-full` to Aurora passes the certificate check. The database URLs of the construct do not change.
