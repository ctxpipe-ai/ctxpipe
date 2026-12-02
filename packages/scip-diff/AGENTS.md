# scip-diff agent instructions

These instructions supplement the repository-root `AGENTS.md`.

`scip_diff` compares the occurrences of two SCIP indexes by document, range and role. It is the one diff tool of the SCIP indexer work: the parity harness of scip-tsrs ([ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md), decision 7) and the accuracy harness of pyrefly (ADR-078, decision 6) use it. Do not make a second copy. Add an option to this crate.

## Commands

Run each command in `packages/scip-diff/`. `rust-toolchain.toml` pins a stable Rust. If rustup does not have it, run `rustup toolchain install` in this folder.

- Build: `cargo build --release --locked`.
- Test: `cargo test --locked`.
- Format and lint: `cargo fmt` and `cargo clippy --locked -- -D warnings`.
- Compare two indexes: `cargo run --release --locked -- <reference.scip> <candidate.scip> --source-root <dir>`.

The check `cargo:test:packages/scip-diff/Cargo.toml` runs `cargo fmt --check`, `cargo clippy --locked -- -D warnings` and `cargo test --locked` (`scripts/checks/projects.mjs`).

## Options

Each option is opt-in. Without an option, the output stays the same as the output of the first version of the tool.

- `--source-root <dir>`: the checkout of the reference. The sample shows the source line of each difference.
- `--characters`: changes the columns of both indexes to characters with the source text. A document that declares no position encoding has UTF-16 columns. Use it when the two indexers write different column units (scip-python writes UTF-16, pyrefly UTF-32). It needs `--source-root`. A source file that the tool cannot read stops the run with an error.
- `--fallback-locals`: counts the fallback locals of each index (a `local N` with no definition in its document). It also gives the "named" counts, without the fallback locals of the reference, for all occurrences and by role. The sample then takes only keys where the reference names a symbol.
- `--differences <file>`: writes each differing key to the file as one JSON line (`path`, `range`, `role`, `kind`, and the symbols that only the `reference` or only the `candidate` has). The parity harness of scip-tsrs classifies these lines by the known differences of ADR-077 decision 3.
- `--strip-module-prefix <prefix>`: removes the prefix from the module name of each reference symbol (`` `src.pkg.mod`/X# `` becomes `` `pkg.mod`/X# ``). scip-python names a module by its path from the project root, and pyrefly by its import name. In a `src/` layout, the prefix is `src.`. Give the option once for each prefix.
- `--ignore-project-package`: writes `. .` as the name and the version of the project package of each index (the package of the symbols that the index defines). The other packages, for example the standard library, stay.
- `--causes python`: the cause classes of Python symbols (nested function, doubled name, and others). The default is `--causes typescript`.

## Rules

- **The defaults do not change.** The parity results of scip-tsrs depend on them. A new behavior is a new option.
- **An index can come from an untrusted indexer.** A range that does not have 3 or 4 elements stops the run, and a source path must stay inside the source root. The memory must stay in proportion to the size of the index: do not copy a long value from the index into each occurrence key.
- **Few dependencies.** The crate depends on `scip`, `protobuf` and `anyhow` only. A new crate version must be on crates.io for at least 7 days (`scripts/ci/check-cargo-lock-age.mjs`).
