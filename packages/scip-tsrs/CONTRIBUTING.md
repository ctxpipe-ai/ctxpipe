# Contributing to scip-tsrs

Thank you for your help. This file gives the commands and the rules of the package. The design is [ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md). The rules of this file come from [`AGENTS.md`](AGENTS.md), which agents read, and from ADR-077. If this file and `AGENTS.md` differ, `AGENTS.md` is correct. The rules of the whole repository are in the root [`CONTRIBUTING.md`](../../CONTRIBUTING.md) and [`AGENTS.md`](../../AGENTS.md).

## Set up

You need git and [rustup](https://rustup.rs/). Run each command in `packages/scip-tsrs/`.

1. Install the pinned Rust toolchain of `rust-toolchain.toml`: `rustup toolchain install`.
2. Install the pinned `scip` command-line tool, which the snapshot tests run (`scip lint`): `scripts/install-scip.sh ~/.local/bin`. The script installs the version of `scip-cli.txt` and checks its SHA-256. Make sure that the folder is on `PATH`.

## Commands

| Task | Command |
| --- | --- |
| Build | `cargo build --release --locked` |
| Test | `cargo test --locked` |
| Format | `cargo fmt` |
| Lint | `cargo clippy --locked -- -D warnings` |
| Update the snapshots | `UPDATE_SNAPSHOTS=1 cargo test --locked --test snapshots` |
| Compare two indexes | `cargo run --release --locked -- <reference.scip> <candidate.scip> --source-root <dir>`, in [`packages/scip-diff`](../scip-diff/) |
| Parity report | `bench/run.sh --parity --results <folder>` |
| Benchmarks | `bench/run.sh --results <folder>` |

- **CI** runs `cargo fmt --check`, `cargo clippy --locked -- -D warnings` and `cargo test --locked`. Run them before you open a pull request.
- **Snapshot update.** The command writes the scip-tsrs outputs to `tests/snapshots/actual/`, and the differences that `known-differences.txt` does not explain to `tests/snapshots/actual/unexplained.txt`. It never changes `tests/snapshots/output/`. Read [`tests/snapshots/README.md`](tests/snapshots/README.md).
- **`scip_diff`** compares the occurrences of two indexes by document, range and role. It names a local symbol by the range of its definition, so a different local number is not a difference.
- **Parity report.** The runner indexes the public repositories of `bench/repos.tsv` with scip-tsrs and scip-typescript 0.6.2, compares them with `scip_diff`, runs `scip lint`, and writes `parity.md`. It fails on a difference that is not in `bench/parity-baseline.tsv`. It needs Docker, 32 GB of memory for the containers and about 15 GB of disk. Read [`PARITY.md`](PARITY.md).
- **Benchmarks.** The runner measures both indexers in Linux containers at fixed memory limits. It needs Docker and 32 GB of memory for the largest limit. Read [`BENCHMARKS.md`](BENCHMARKS.md), "Run the benchmarks again".

## Rules

### Calls to tsrs go through `src/tsrs.rs`

Put all calls to a `tsrs_*` crate and all `unsafe` code in `src/tsrs.rs`. The other modules use only the types and the functions of that module. They read the AST types only through the traits `NodeApi`, `SymbolApi`, `SourceFileApi` and `TypeApi` of `src/tsrs.rs`, never through a method of a tsrs crate. Add a new accessor to one of these traits. Then a tsrs upgrade changes only `src/tsrs.rs`.

When you need a tsrs function that is `pub(crate)`, use its public `_exported` wrapper or a `tsrs_ls` function that does the same work. If neither exists, copy the smallest logic that you need into `src/tsrs.rs`, with a comment that names the upstream function.

### Pins and the age of crates

- Each tsrs crate has the same exact pin (`=<version>`). An upgrade changes all pins in one pull request.
- `Cargo.lock` is committed. Build with `--locked`.
- A crate version that a pull request adds must be on crates.io for at least 7 days. A crate from a git source or another registry is not permitted. CI checks this (`scripts/ci/check-cargo-lock-age.mjs` in the repository root).

### The outputs of scip-typescript 0.6.2 are the reference

- Do not change `tests/snapshots/output/`. These files are the outputs of scip-typescript 0.6.2.
- A difference from 0.6.2 is a bug, or an entry in `tests/snapshots/known-differences.txt` with its class from ADR-077, decision 3 (the list is also in [`README.md`](README.md)). Never add an entry without a class.
- An addition (class 8) changes no symbol, range or role. Each addition is in `tests/snapshots/additions.txt`.
- Do not change a symbol string of scip-typescript. Consumers and cross-repository links depend on them.

### Fixtures and licenses

- A ported fixture keeps its attribution in `tests/snapshots/README.md`.
- A vendored package keeps its `LICENSE` file.
- This package is Apache-2.0. Code that you copy from another Apache-2.0 project keeps a comment that names its source file and commit, and the project goes in `NOTICE`.
- The package has no `package.json`. It is not a pnpm workspace package.

## Pull requests

The package is part of the [ctxpipe](https://github.com/ctxpipe-ai/ctxpipe) repository. Open a pull request against `main`. Each pull request carries a changeset (`pnpm changeset`); a change of this package gets an empty one, because the package is not published. The repository is public. Keep the names, the ids and the repositories of customers and users out of code, tests, commits and pull request text.

## Security problems

Do not report a security problem in a public issue or pull request. Report it privately through [GitHub private vulnerability reporting](https://github.com/ctxpipe-ai/ctxpipe/security/advisories/new) of the ctxpipe repository.
