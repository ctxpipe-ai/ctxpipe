---
"@ctxpipe/aws-cdk": patch
---

fix: **AWS CDK:** A failed first deploy can roll back and be deleted cleanly. Before, the database URL writer gave a fixed physical ID on delete, and CloudFormation ended in `ROLLBACK_FAILED`.
