---
"@ctxpipe/aws-cdk": patch
---

fix: **Codesearch:** The index of a repository no longer fails when its last step, or the check of its branch, takes more than 10 seconds. A check of a branch that no caller waits for stops, so that it does not delay the index of other repositories.
