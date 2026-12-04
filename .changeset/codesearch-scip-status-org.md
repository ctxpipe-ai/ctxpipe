---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch SCIP status route answers only the service token of the repository, keeps each run in the organization of its token, and its error text holds no data path. The tree route needs the repository in the organization of each token.
