---
"@ctxpipe/aws-cdk": patch
---

improvement: Update evlog from 2.14.1 to 2.37.0 in the backend, codesearch and the UI. The logs keep the same fields: the Postgres error code of a failed query stays in the log, and the redacted fields stay redacted. The request log of a streamed response now comes when the stream ends. ctxpipe removes the `evlog` command that evlog 2.30 and later install, because ctxpipe uses only the library.
