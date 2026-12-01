---
"@ctxpipe/aws-cdk": patch
---

improvement: codesearch keeps the indexer caches and the temp files of each repository apart from those of the other repositories. The size limit of the indexer caches now removes the caches of the least recently used repositories first.
