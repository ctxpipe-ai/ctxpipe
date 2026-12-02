---
"@ctxpipe/aws-cdk": minor
---

feature!: codesearch runs each SCIP indexer, each `zoekt-index` run and each structural search in the checkout sandbox. Each job has its own uid, sees only its own repository, and has no network. For this, the codesearch task runs as root, its EFS access point keeps the uids of the client, and only the codesearch task role gets EFS root access. The AWS CDK self-host needs no action: Fargate has Landlock ABI 2. A Docker Compose host needs Linux 5.19 or later with Landlock in the LSM list (Landlock ABI 2). At start, codesearch checks the sandbox and exits when the check fails. C# and C/C++ repositories get no code graph for now: their indexers need a temp folder that all jobs share, and the sandbox gives none, so they skip. A structural search with a pattern of one metavariable (such as `$A`) now answers HTTP 400 when it has globs, paths, or a language that ast-grep does not name.
