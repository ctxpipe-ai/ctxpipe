---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch volume lock is held until codesearch releases it or ends. Two root checks in a checkout do not follow a symlink. The legacy index route answers a failed run with no data path. The delete step that marks a repository has a new name, so no old durable record replays into it. A rollback of the CDK run-task provider also waits for each of its tasks that ECS already stops. A contract test pins the token subject of each backend client to the subject of its codesearch route. The sandbox wrapper gives the `/dev/shm` scratch grant only to the SCIP job uid, and codesearch logs a warn that names each entry of another owner in `/dev/shm`, which stops C and C++ indexing.
