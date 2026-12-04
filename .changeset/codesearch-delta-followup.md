---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch SCIP status route answers only the index token of the repository, in its organization, and its error text holds no data path. The tree route needs the repository in the organization of each token. The volume lock is held until codesearch releases it or ends. Two root checks in a checkout do not follow a symlink. An ingestion that activates during a repository delete keeps the delete mark. A rollback of the CDK run-task provider waits until each of its tasks has stopped.
