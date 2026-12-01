# checkout-sandbox agent instructions

These instructions supplement the repository-root `AGENTS.md`.

`checkout-sandbox` runs one codesearch job (a SCIP indexer, a `zoekt-index` run or an `ast-grep` request) in a sandbox. [ADR-079](../../.ai/memory/decisions/ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md) is the design: read decisions 2, 3, 5 and 8 before a change. The codesearch image builds a static binary (`apps/codesearch/Dockerfile`, stage `checkout-sandbox`) into `/usr/local/bin/checkout-sandbox`.

## Commands

The binary has three commands for the broker. Each needs root.

- `checkout-sandbox run -- <command> [args...]`: the broker gives the grants on file descriptor 3 (`src/grants.rs` has the format). The wrapper closes each other descriptor above stderr, starts the job in a new session as the job uid, with Landlock and the seccomp filter, waits for it, and runs the reaper.
- `checkout-sandbox reap <job uid>`: ends each process of a job uid. The broker runs it when a wrapper is gone.
- `checkout-sandbox self-test --uid <job uid>`: the start self-test of codesearch.

A fourth command, `checkout-sandbox probe <action> [arg]`, is internal. The self-test runs it as a job in the sandbox to try one action. It is not part of the broker interface.

The job uid is also the job gid. It is between 1 and 999999. Its reaper uid is the job uid plus 1000000, so that no job uid is the reaper uid of another job. Each job uid has a process limit of 512 (`RLIMIT_NPROC`).
Exit codes of `run` and `reap`: the exit code of the job (`run` only; 128 + the signal when a signal ended it); 125 when a step of the sandbox or the reaper could not start, and then the job did not run; 124 when processes of the job uid are left after the time limit of the reaper; 2 for a wrong command line. A job can also exit with 125 or 124 itself. Thus the wrapper also writes one stderr line that starts with `checkout sandbox unavailable:` or `checkout sandbox reaper:`, and the broker reads the exit code together with that line.

## Development

Run each command in `packages/checkout-sandbox/`. `rust-toolchain.toml` pins a stable Rust.

- Format, lint and test: `cargo fmt`, `cargo clippy --locked -- -D warnings` and `cargo test --locked`. These host tests check the grants format and the seccomp program of x86_64 and aarch64 on any OS. On Linux, a test also checks the system call numbers against the C library.
- The binary works only on Linux. The trap tests run the binary of the codesearch image as root: `apps/codesearch/src/domain/sandbox/checkoutSandbox.traps.test.ts`, in the codesearch lane.

## Rules

- **Fail closed.** A step that fails stops the job with exit 125. No env variable, option or config turns a step off.
- **No tenant data in argv.** Paths come through the grants pipe (ADR-079, decision 7).
- **The reaper keeps its own real uid.** It must never signal a root process (ADR-079, decision 2).
- **Few dependencies.** The crate depends on `landlock` and `libc` only. A new crate version must be on crates.io for at least 7 days (`scripts/ci/check-cargo-lock-age.mjs`).
