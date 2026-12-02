---
"@ctxpipe/aws-cdk": patch
---

fix: Codesearch skips the code graph of a repository that has a symlink to a path outside it, for each language, not only for Python. Code search still indexes that repository.
