---
"@ctxpipe/aws-cdk": patch
---

fix: The code indexers of codesearch no longer try to download Go modules, Rust crates or Maven artifacts while they index. A repository with a dependency that is not on disk indexes or skips at once.
