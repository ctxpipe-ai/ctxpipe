---
"@ctxpipe/aws-cdk": patch
---

fix: The indexing of a repository no longer fails when its last step, or the check of its branch, takes more than 10 seconds. A check of a branch that no caller waits for now stops, so that it does not delay the indexing of other repositories.
