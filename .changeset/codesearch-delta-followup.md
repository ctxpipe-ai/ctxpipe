---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch volume lock is held until codesearch releases it or ends. Two root checks in a checkout do not follow a symlink. The legacy index route answers a failed run with no data path. A rollback of the CDK run-task provider also waits for each of its tasks that ECS already stops. The sandbox wrapper gives the `/dev/shm` scratch grant only to the SCIP job uid, and codesearch logs a warn that names each entry of another owner in `/dev/shm`, which stops C and C++ indexing.
