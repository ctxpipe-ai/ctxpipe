---
"@ctxpipe/aws-cdk": patch
---

fix: each codesearch SCIP indexer job has a wall-clock limit. A job past its limit ends through the sandbox wrapper and is a skip with the reason `timeout`, so a long job no longer stops each clone and fills the index pipelines.
