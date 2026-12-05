---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch SCIP status route keeps each run in the organization of its token, and the error text of an index phase holds no data path. Each route under `/{repoId}/index` accepts only the index token of the backend for that repository, and the purge only the purge token of that repository. The tree route needs the repository in the organization of each token. Resolve-ref refuses a Workspace token that does not link the repository.
