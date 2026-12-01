---
"@ctxpipe/aws-cdk": patch
---

fix: A large Cargo workspace root that does not fit in the memory of the Rust indexer is now indexed. It runs again without its dependencies. Its index has less detail: references into dependencies are not recorded, and fewer references inside the workspace are. Before, the root was not indexed at all.
