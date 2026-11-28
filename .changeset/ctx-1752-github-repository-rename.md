---
"@ctxpipe/aws-cdk": patch
---

feature: When a linked GitHub repository is renamed or moved to another owner, ctxpipe moves its pull request and issue mirrors to the new name and changes the `repository` value of its source file, in one host commit. The link keeps its pin, so no unlink retraction and no new backfill start (CTX-1752).
