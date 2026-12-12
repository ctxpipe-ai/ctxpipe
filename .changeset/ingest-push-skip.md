---
"@ctxpipe/aws-cdk": patch
---

improvement: A push ingestion skips the `classify-kind`, `apis`, and `dependencies` steps of a root whose files did not change since the last up-to-date run, and skips `instruction-areas` when no practice document changed. The manual re-index and a re-ingestion still run each step.
