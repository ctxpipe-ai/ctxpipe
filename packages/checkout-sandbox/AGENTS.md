# checkout-sandbox agent instructions

These instructions supplement the repository-root `AGENTS.md`.

`checkout-sandbox` runs one codesearch job (a SCIP indexer, a `zoekt-index` run or an `ast-grep` request) in a sandbox. [ADR-079](../../.ai/memory/decisions/ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md) is the design: read decisions 2, 3, 5 and 8 before a change. The codesearch image builds a static binary (`apps/codesearch/Dockerfile`, stage `checkout-sandbox`) into `/usr/local/bin/checkout-sandbox`.

## Commands

The binary has these commands for the broker. Each needs root.

- `checkout-sandbox run -- <command> [args...]`: the broker gives the grants on file descriptor 3 (`src/grants.rs` has the format) and a status pipe on file descriptor 4. The wrapper closes each other descriptor above stderr, starts the job in a new session as the job uid, with only the env of the grants, Landlock and the seccomp filter, waits for it, runs the reaper, and writes its result on the status pipe.
- `checkout-sandbox reap <job uid>`: ends each process of a job uid, then removes each entry of the uid in the scratch folder (`/dev/shm`). The broker runs it when a wrapper is gone.
- `checkout-sandbox self-test --uid <job uid>`: the start self-test of codesearch.
- `checkout-sandbox reap-all`: the first step of the recovery at a start. It ends the processes of each job uid that has one and removes each entry of the job uid range in the scratch folder `/dev/shm`. It exits with 124 when a process or a scratch entry of the job uid range is left or the scratch folder cannot be listed, and with 125 (`unavailable:`) when it cannot list `/proc` or cannot start a reaper. It keeps each entry of another owner in `/dev/shm`, which stops each scratch job, and writes one `scratch blocked:` line on stderr for each such entry; codesearch logs it as the warn `codesearch.sandbox.scratch_blocked`. Then it removes each `/tmp/checkout-sandbox-self-test-*` folder that a crashed self-test left, and exits with 125 when it cannot. A crash of codesearch frees the volume lock while a job process can still run, so no file is walked before this step passes.

- `checkout-sandbox chown-tree <uid>`, `recover` and `remove-tree`: the tree walks of the broker. The absolute paths come on stdin, each one ends with NUL. `chown-tree` gives each entry to the uid (0 gives it back to root). `recover` gives each entry of a job id back to root and writes their count. `remove-tree` removes the tree. Each walk goes from folder to folder by name, so a job tree deeper than `PATH_MAX` does not stop it, and it never follows a symlink. Each exits with 0, 1 when a step failed, and 2 for a wrong command line.

A further command, `checkout-sandbox probe <action> [arg]`, is internal. The self-test runs it as a job in the sandbox to try one action. It is not part of the broker interface.

The job uid is also the job gid. The job uid is between 100000 and 999999, so that no user or group of the image has it. Its reaper uid is the job uid plus 1000000, so that no job uid is the reaper uid of another job. Each job uid has a process limit of 512 (`RLIMIT_NPROC`). The one supplementary group of the job is the scope gid of its repository (the `group` grant, from 2000000, CTX-1893); the reaper has no supplementary group.

The result of `run` is one line on the status pipe (ADR-079, decision 2):

- `exit <code>`: the job ran, and the reaper ended each process of the job uid. 128 + the signal when a signal ended the job.
- `unavailable: <reason>`: a step before the exec failed, and the job did not run.
- `reaper: <reason>`: processes or scratch entries of the job uid can be left (the reaper did not end within its time limit, could not remove a scratch entry, or could not start).

The `scratch` grant (CTX-1928) names `/dev/shm`. codesearch gives it only to a SCIP job of scip-clang, and the SCIP slot runs one at a time. The wrapper itself refuses the grant (`unavailable:`) to each uid other than the one SCIP job uid, 100000 (`SCRATCH_JOB_UID` in `src/grants.rs`, `JOB_UID_PARTS.scip` in codesearch). The wrapper gives the folder only what scip-clang needs there (`src/linux/confine.rs`): a regular file to read, write and remove, and no Execute right. No scratch grant lets a job make a folder, a symlink, a FIFO, a socket or a device, or a link to another folder (no `Refer` right). `/tmp` is no scratch folder: the MSBuild build host of scip-dotnet needs a UNIX socket there, and a job makes no socket (`src/filter.rs`), so C# skips with `sandbox_unsupported`. The kernel refuses a hard link to a file of another uid, so a link in `/dev/shm` is an entry of the job uid. The reaper removes the scratch entries of the job uid as the job uid, after the last process of the uid ended, so the sticky bit of the folder keeps the entries of each other uid. The wrapper refuses a job with the scratch grant (`unavailable:`) when the scratch folder is not a folder of root with mode 1777 on a tmpfs, or when it holds any entry, also one of the job uid. seccomp refuses `memfd_create` and `memfd_secret` to each job.

The job keeps stderr and sets its own exit code, so the broker reads only the status line. No line means that the wrapper is gone: the broker runs `reap`. For a person, `run` also writes the reason to stderr and exits with 125 (`unavailable`) or 124 (`reaper`). `reap` exits with 0, 124 when processes or scratch entries are left, 125 when it could not start, and 2 for a wrong command line.

## Development

Run each command in `packages/checkout-sandbox/`. `rust-toolchain.toml` pins a stable Rust.

- Format, lint and test: `cargo fmt`, `cargo clippy --locked -- -D warnings` and `cargo test --locked`. These host tests check the grants format and the seccomp program of x86_64 and aarch64 on any OS. On Linux, tests also check the system call numbers against the C library, and that the scratch folder must be a tmpfs.
- The binary works only on Linux. The trap tests run the binary of the codesearch image as root: `apps/codesearch/src/domain/sandbox/checkoutSandbox.traps.test.ts`, in the codesearch lane.

## Rules

- **Fail closed.** A step that fails stops the job with exit 125. No env variable, option or config turns a step off.
- **No tenant data in argv.** Paths come through the grants pipe (ADR-079, decision 7).
- **The reaper keeps its own real uid.** It must never signal a root process (ADR-079, decision 2).
- **Few dependencies.** The crate depends on `landlock` and `libc` only. A new crate version must be on crates.io for at least 7 days (`scripts/ci/check-cargo-lock-age.mjs`).
