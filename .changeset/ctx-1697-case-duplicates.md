---
"@ctxpipe/aws-cdk": patch
---

improvement: **Knowledge plane:** Two paths of a Workspace that differ only in case (for example `Billing.md` and `billing.md`) are one document in search and reads. The hourly check repairs such paths. When the copies are the same, or ctxpipe owns the file, a commit keeps the lowercase path. Else a pull request merges the two edited copies for a person to review.
