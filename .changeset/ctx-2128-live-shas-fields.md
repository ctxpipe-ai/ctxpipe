---
"@ctxpipe/aws-cdk": patch
---

fix: The cleanup of old code search checkouts no longer reads every step output of the unfinished ingestion and index runs. It reads only the commit fields. This removes a burst of database reads after each push and each hour.
