# The pyrefly accuracy harness

The harness measures pyrefly `--report-scip` against scip-python 0.6.8, the Python SCIP indexer of codesearch before the switch ([ADR-078](../../../../.ai/memory/decisions/ADR-078-pyrefly-report-scip-for-python-in-codesearch.md), decision 6). A pyrefly pin change in `apps/codesearch/release-assets.txt` must carry a pass of the harness.

## Why it is here

The harness calls `preparePyreflyRun` of `src/domain/indexing/pyreflyRun.ts`, the function that codesearch uses. Thus the harness and codesearch run pyrefly with the same command line and the same run config. The harness reads the pins of `release-assets.txt` next to it. Its pure part (`report.ts`) has unit tests in the codesearch Vitest lane.

## Run it

Run it from the repository root on an agent host:

```sh
bun apps/codesearch/src/scipAccuracy/harness.ts
```

- `--report <file>` writes the report to another file. The default is `apps/codesearch/PYREFLY-ACCURACY.md`, the report of the pin. Commit that report with a pin change.
- `--repos <name,...>` runs only some repositories, for a smoke run. It needs `--report`, and the report says `PARTIAL`: a partial run is not a pass of the bar.

The `factory` check `build:pyrefly-accuracy:apps/codesearch/src/scipAccuracy/harness.ts` runs the harness when the pin, the run config or the harness changes (`scripts/checks/projects.mjs`). It writes its report to `.ci-results/checks/pyrefly-accuracy.md`, not into the checkout. Only a host runs it, never CI.

Before you start a full run:

1. Make sure that no other large index or build runs on the host.
2. Make sure that `sysctl kern.num_files` is below 300,000. The harness also checks this before each index, and it stops above the limit.
3. Make sure that the default Colima VM runs. The harness uses its socket (`~/.colima/default/docker.sock`). It does not change the docker context.

## What it does

1. It reads the pyrefly line for the CPU of the host from `release-assets.txt` in the checkout (the candidate) and on the merge base with `origin/main` (the pinned version). Without a pinned line, or with the same line, the bar is the bar of the first switch.
2. When the candidate line is new, it runs `scripts/ci/check-release-assets-age.mjs` first: the release and the asset must be on GitHub for at least 7 days. When that script is not in the checkout, the harness refuses the candidate. It downloads each binary on the host, and it refuses a binary whose SHA-256 is not the SHA-256 of its line.
3. It downloads each repository as a GitHub tarball at a fixed commit. It runs no code of a repository.
4. It runs each indexer in a Linux container on the default Colima VM, one at a time: no network, a read-only file system, checkout and run config, and only a work folder writable. The host writes no file into the work folder, and it reads a file of the work folder only when it is a regular file, not a symbolic link. The image (`runner.Dockerfile`) is the oracle environment of the old codesearch image: Debian trixie Python, Node 26 and scip-python 0.6.8. `measure.py` records the exit code, the wall time and the peak RSS.
5. It compares each pyrefly index with the oracle index through `scip_diff` (`packages/scip-diff`, with `--characters --fallback-locals --causes python`), and the candidate with the pinned version. The project package of both sides is `. .` (`--ignore-project-package`, difference class 5 of decision 7). When the run config has a search root below the checkout (for example `<checkout>/src`), it also compares without the matching prefix of the scip-python module names (`--strip-module-prefix src.`, difference class 7). The bar uses that share. For each repository with an adjustment, the report names the adjustment with its class and cause, and shows the raw share beside the adjusted one.
6. It writes the report and exits 1 when the candidate fails the bar.

The cache is in `~/.cache/ctxpipe-scip-accuracy/`: the checkouts, the pyrefly binaries, the oracle indexes (by repository commit and scip-python version), and the diff outputs of each run with their samples.
