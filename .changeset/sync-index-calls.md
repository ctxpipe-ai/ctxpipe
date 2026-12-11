---
"@ctxpipe/aws-cdk": patch
---

fix: The last indexing step of a large repository no longer fails when it takes more than 10 seconds. A check of the branch of a repository that does not answer now stops when its caller is gone, and does not block the indexing of other repositories.
