---
"@ctxpipe/aws-cdk": patch
---

fix: The code indexers of codesearch can download Go modules, Rust crates and Maven artifacts again while they index. Only an index run in the checkout sandbox, which has no network, keeps them off their registries.
