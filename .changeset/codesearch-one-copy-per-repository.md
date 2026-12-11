---
"@ctxpipe/aws-cdk": patch
---

improvement: **Codesearch:** codesearch needs less disk. It keeps one git clone of each repository, with a worktree for each checkout, and every hour it deletes the checkouts that no reader needs. It keeps the indexer caches of each repository apart, with a limit of 20 GB that removes the least recently used caches first. The first clone of a very large repository downloads only the commits that it needs, and an abandoned clone stops within about one minute.
