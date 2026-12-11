---
"@ctxpipe/aws-cdk": patch
---

improvement: **Knowledge plane:** Two paths of a Workspace that differ only in case (for example `Billing.md` and `billing.md`) are one document in search and reads. The hourly check repairs such paths. A commit keeps the lowercase path when the copies are the same or ctxpipe owns the file, and a pull request merges two edited copies for a person to review.
