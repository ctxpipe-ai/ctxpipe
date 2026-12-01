---
"@ctxpipe/aws-cdk": patch
---

fix: Rust code intelligence now indexes each Cargo workspace root of a repository, also when the crates are in subfolders and the repository has no root `Cargo.toml`. Before this change, most Rust repositories gave no Rust index. rust-analyzer runs with no build scripts and no proc-macro expansion, and the indexer environment pins the Rust toolchain and the compiler. A root that fails, or that uses more memory than one indexer can have, makes the repository complete with issues, and the other roots continue.
