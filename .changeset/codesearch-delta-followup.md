---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch volume lock is held until codesearch releases it or ends. Two root checks in a checkout do not follow a symlink. The legacy index route answers a failed run with no data path. The delete step that marks a repository has a new name, so no old durable record replays into it. A rollback of the CDK run-task provider also waits for each of its tasks that ECS already stops.
