---
"@ctxpipe/aws-cdk": minor
---

feature: codesearch runs each SCIP indexer, each `zoekt-index` run and each structural search in the checkout sandbox. Each job has its own uid, sees only its own repository, and has no network. For this, the codesearch task runs as root, its EFS access point keeps the uids of the client, and only the codesearch task role gets EFS root access. The data of earlier releases stays. The codesearch host needs Linux 5.19 or later (Landlock ABI 2). At start, codesearch checks the sandbox and exits when the check fails.
