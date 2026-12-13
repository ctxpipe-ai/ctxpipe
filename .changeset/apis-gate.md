---
"@ctxpipe/aws-cdk": patch
---

improvement: An `apis` ingestion step starts no model when each operation that the scripts found in its root already has its file. This cuts the model cost of a push.
