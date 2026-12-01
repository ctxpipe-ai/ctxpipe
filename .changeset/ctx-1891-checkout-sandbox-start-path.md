---
"@ctxpipe/aws-cdk": minor
---

feature: codesearch runs each SCIP indexer, each `zoekt-index` run and each structural search in the checkout sandbox. Each job has its own uid, sees only its own repository, and has no network. The codesearch host needs Linux 5.19 or later (Landlock ABI 2). At start, codesearch checks the sandbox and exits when the check fails.
