# scip-tsrs agent instructions

These instructions supplement the repository-root `AGENTS.md`. The design is [ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md).

scip-tsrs is a SCIP indexer for TypeScript and JavaScript in Rust, on the tsrs compiler crates. It writes the symbol strings of scip-typescript 0.6.2. The package is Apache-2.0 (`LICENSE`, `NOTICE`); the rest of the repository is MIT.

## Commands

Run each command in `packages/scip-tsrs/`. `rust-toolchain.toml` pins the Rust version that the tsrs crates need. If rustup does not have it, run `rustup toolchain install` in this folder.

- Build: `cargo build --release --locked`.
- Test: `cargo test --locked`. The snapshot tests run `scip lint`, so the pinned `scip` must be on `PATH`: `scripts/install-scip.sh ~/.local/bin` installs the version of `scip-cli.txt` and checks its SHA-256.
- Format and lint: `cargo fmt` and `cargo clippy --locked -- -D warnings`.
- Snapshot update: `UPDATE_SNAPSHOTS=1 cargo test --locked --test snapshots` writes the actual outputs and the unexplained differences to `tests/snapshots/actual/`. Read `tests/snapshots/README.md`.
- Parity harness: `bench/run.sh --parity --results <folder>` indexes the repositories of `bench/repos.tsv` with scip-tsrs and scip-typescript 0.6.2, compares them with `scip_diff`, runs `scip lint` and writes `parity.md`. Read `PARITY.md`. The host check `build:scip-tsrs-parity:packages/scip-tsrs/bench/run.sh` runs it through `factory check` when the indexer, its pins or the harness changes.
- Compare two indexes: use `scip_diff` of [`packages/scip-diff`](../scip-diff/AGENTS.md). Run `cargo run --release --locked -- <reference.scip> <candidate.scip> --source-root <dir>` in `packages/scip-diff/`. It compares the occurrences by document, range and role.

The check `cargo:test:packages/scip-tsrs/Cargo.toml` runs `cargo fmt --check`, `cargo clippy --locked -- -D warnings` and `cargo test --locked` (`scripts/checks/projects.mjs`).

## Rules

- **The tsrs seam.** All calls to a `tsrs_*` crate and all `unsafe` code go in `src/tsrs.rs`. The other modules use only the types and the functions of that module. They read the re-exported AST types only through the traits `NodeApi`, `SymbolApi`, `SourceFileApi` and `TypeApi` of `src/tsrs.rs`, never through a method of a tsrs crate. A new accessor goes in one of these traits. A tsrs upgrade then changes only `src/tsrs.rs`.
- **Pins.** Each tsrs crate has the same exact pin (`=<version>`). An upgrade changes all pins in one pull request. A new crate version must be on crates.io for at least 7 days (`scripts/ci/check-cargo-lock-age.mjs`).
- **The 0.6.2 outputs are the reference.** Do not change `tests/snapshots/output/`. A difference from 0.6.2 is a bug, or an entry in `tests/snapshots/known-differences.txt` with its class from ADR-077 decision 3. Never add an entry without a class.
- **Fixtures.** A ported fixture keeps its attribution in `tests/snapshots/README.md`. A vendored package keeps its `LICENSE`.
- **No `package.json` in the package directory.** The package is not a pnpm workspace package (ADR-077 decision 1).
