---
"@ctxpipe/aws-cdk": patch
---

fix: Go code intelligence now covers each module of a repository. Before, scip-go indexed only the module at the repository root. Now each Go module is a scip-go run of its own, one at a time. A module that a `go.work` file uses runs with that workspace. When some modules fail, the other modules are indexed and the repository shows an issue. The indexer uses the Go toolchain of the image.
