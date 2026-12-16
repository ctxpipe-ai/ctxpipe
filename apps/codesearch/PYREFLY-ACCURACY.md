# pyrefly accuracy report: pyrefly 1.5.2

`apps/codesearch/src/scipAccuracy/harness.ts` writes this file (ADR-078, decision 6). Do not edit it by hand.

- **Date:** 2026-12-14
- **Candidate:** pyrefly 1.5.2 (the pyrefly line of `apps/codesearch/release-assets.txt` in the checkout).
- **Pinned version:** pyrefly 1.5.0 (the pyrefly line of `release-assets.txt` on the merge base with `main`). The bar is the bar of a version bump.
- **Oracle:** scip-python 0.6.8 with a 16,000 MB heap (`NODE_OPTIONS=--max-old-space-size=16000 scip-python index . --output <shard>`), the command line of codesearch before the switch.
- **pyrefly command line:** `/opt/pyrefly/pyrefly check --config <run config> --report-scip <shard> --skip-interpreter-query --python-version 3.11 --threads 1 --output-format omit-errors --progress-bar no`, from `preparePyreflyRun` (the same function as codesearch).
- **Environment:** a Linux container (ctxpipe-scip-accuracy-runner:4dcf2644310c) on the default Colima VM of an agent host (24 CPUs and 67289079808 bytes of memory, aarch64), not the bare host. Each run has no CPU or memory limit of its own, and the runs are one at a time.
- **Checkouts:** GitHub tarballs at the commits below, without `.git`. When `pyproject.toml` gives no version, a `git` stub of the runner image gives scip-python the version `.`: without an answer of `git`, scip-python stops with an error.

## Result: PASS

Each repository of this run meets the bar.

## Accuracy and memory

Each share is against scip-python, as a share of the occurrences of scip-python. **Named** leaves out the fallback locals of scip-python (a `local N` with no definition in its document). The definition and reference columns are named same shares. Extra is a count of occurrences that only pyrefly has. A repository with a row "raw" has adjustments (see Adjustments): the bar uses the row above it.

| Repository | Indexer | Exit | Documents | Wall s | Peak RSS MiB | Same, all | Same, named | Different, named | Missing, named | Extra, named | Definitions | References |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| zulip | scip-python 0.6.8 | 0 | 2,017 | 75.2 | 3,360 |  |  |  |  |  |  |  |
| zulip | pyrefly 1.5.0 | 0 | 2,017 | 6.3 | 419 | 84.51% | 96.68% | 2.91% | 0.41% | 50,262 | 98.18% | 96.35% |
| zulip | pyrefly 1.5.2 | 0 | 2,017 | 6.4 | 401 | 84.51% | 96.68% | 2.91% | 0.41% | 50,262 | 98.18% | 96.35% |
| zulip | pyrefly 1.5.2, raw | 0 | 2,017 | 6.4 | 401 | 36.20% | 41.39% | 58.21% | 0.41% | 50,262 | 46.70% | 40.20% |
| django | scip-python 0.6.8 | 0 | 2,941 | 117.4 | 4,567 |  |  |  |  |  |  |  |
| django | pyrefly 1.5.0 | 0 | 2,941 | 9.7 | 600 | 86.27% | 96.10% | 3.42% | 0.47% | 67,346 | 98.71% | 95.27% |
| django | pyrefly 1.5.2 | 0 | 2,941 | 9.8 | 600 | 86.27% | 96.10% | 3.42% | 0.47% | 67,346 | 98.71% | 95.27% |
| python-zulip-api | scip-python 0.6.8 | 0 | 208 | 11.2 | 554 |  |  |  |  |  |  |  |
| python-zulip-api | pyrefly 1.5.0 | 0 | 208 | 0.9 | 121 | 88.47% | 95.30% | 3.86% | 0.84% | 2,566 | 98.97% | 94.21% |
| python-zulip-api | pyrefly 1.5.2 | 0 | 208 | 1.0 | 110 | 88.47% | 95.30% | 3.86% | 0.84% | 2,566 | 98.97% | 94.21% |
| python-zulip-api | pyrefly 1.5.2, raw | 0 | 208 | 1.0 | 110 | 44.26% | 47.67% | 51.49% | 0.84% | 2,566 | 34.66% | 51.50% |
| thunderbird-accounts | scip-python 0.6.8 | 0 | 229 | 9.5 | 598 |  |  |  |  |  |  |  |
| thunderbird-accounts | pyrefly 1.5.0 | 0 | 229 | 0.9 | 110 | 77.38% | 96.52% | 2.55% | 0.94% | 7,080 | 99.08% | 95.67% |
| thunderbird-accounts | pyrefly 1.5.2 | 0 | 229 | 0.9 | 110 | 77.38% | 96.52% | 2.55% | 0.94% | 7,081 | 99.08% | 95.67% |
| thunderbird-accounts | pyrefly 1.5.2, raw | 0 | 229 | 0.9 | 110 | 33.58% | 41.86% | 57.21% | 0.94% | 7,081 | 35.35% | 44.02% |
| sygnal | scip-python 0.6.8 | 0 | 39 | 5.5 | 335 |  |  |  |  |  |  |  |
| sygnal | pyrefly 1.5.0 | 0 | 39 | 0.2 | 78 | 86.16% | 95.75% | 3.69% | 0.56% | 758 | 99.26% | 94.71% |
| sygnal | pyrefly 1.5.2 | 0 | 39 | 0.2 | 77 | 86.16% | 95.75% | 3.69% | 0.56% | 758 | 99.26% | 94.71% |

## Shares by role

The same, different and missing shares of the occurrences of scip-python, and the extra occurrences, for all occurrences and for the named occurrences, in total and for definitions and references.

| Repository | Indexer | Occurrences | Role | Same | Different | Missing | Extra |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| zulip | pyrefly 1.5.0 | all | total | 84.51% | 10.34% | 5.15% | 3,362 |
| zulip | pyrefly 1.5.0 | all | definitions | 98.18% | 1.82% | 0.00% | 304 |
| zulip | pyrefly 1.5.0 | all | references | 81.92% | 11.96% | 6.13% | 3,058 |
| zulip | pyrefly 1.5.0 | named | total | 96.68% | 2.91% | 0.41% | 50,262 |
| zulip | pyrefly 1.5.0 | named | definitions | 98.18% | 1.82% | 0.00% | 304 |
| zulip | pyrefly 1.5.0 | named | references | 96.35% | 3.15% | 0.50% | 49,958 |
| zulip | pyrefly 1.5.0, raw | all | total | 36.20% | 58.65% | 5.15% | 3,362 |
| zulip | pyrefly 1.5.0, raw | all | definitions | 46.70% | 53.30% | 0.00% | 304 |
| zulip | pyrefly 1.5.0, raw | all | references | 34.21% | 59.67% | 6.13% | 3,058 |
| zulip | pyrefly 1.5.0, raw | named | total | 41.39% | 58.21% | 0.41% | 50,262 |
| zulip | pyrefly 1.5.0, raw | named | definitions | 46.70% | 53.30% | 0.00% | 304 |
| zulip | pyrefly 1.5.0, raw | named | references | 40.20% | 59.30% | 0.50% | 49,958 |
| zulip | pyrefly 1.5.2 | all | total | 84.51% | 10.34% | 5.15% | 3,362 |
| zulip | pyrefly 1.5.2 | all | definitions | 98.18% | 1.82% | 0.00% | 304 |
| zulip | pyrefly 1.5.2 | all | references | 81.92% | 11.96% | 6.13% | 3,058 |
| zulip | pyrefly 1.5.2 | named | total | 96.68% | 2.91% | 0.41% | 50,262 |
| zulip | pyrefly 1.5.2 | named | definitions | 98.18% | 1.82% | 0.00% | 304 |
| zulip | pyrefly 1.5.2 | named | references | 96.35% | 3.15% | 0.50% | 49,958 |
| zulip | pyrefly 1.5.2, raw | all | total | 36.20% | 58.65% | 5.15% | 3,362 |
| zulip | pyrefly 1.5.2, raw | all | definitions | 46.70% | 53.30% | 0.00% | 304 |
| zulip | pyrefly 1.5.2, raw | all | references | 34.21% | 59.67% | 6.13% | 3,058 |
| zulip | pyrefly 1.5.2, raw | named | total | 41.39% | 58.21% | 0.41% | 50,262 |
| zulip | pyrefly 1.5.2, raw | named | definitions | 46.70% | 53.30% | 0.00% | 304 |
| zulip | pyrefly 1.5.2, raw | named | references | 40.20% | 59.30% | 0.50% | 49,958 |
| django | pyrefly 1.5.0 | all | total | 86.27% | 10.79% | 2.94% | 6,878 |
| django | pyrefly 1.5.0 | all | definitions | 98.71% | 1.23% | 0.06% | 528 |
| django | pyrefly 1.5.0 | all | references | 82.84% | 13.43% | 3.73% | 6,350 |
| django | pyrefly 1.5.0 | named | total | 96.10% | 3.42% | 0.47% | 67,346 |
| django | pyrefly 1.5.0 | named | definitions | 98.71% | 1.23% | 0.06% | 528 |
| django | pyrefly 1.5.0 | named | references | 95.27% | 4.12% | 0.61% | 66,818 |
| django | pyrefly 1.5.2 | all | total | 86.27% | 10.79% | 2.94% | 6,878 |
| django | pyrefly 1.5.2 | all | definitions | 98.71% | 1.23% | 0.06% | 528 |
| django | pyrefly 1.5.2 | all | references | 82.84% | 13.43% | 3.73% | 6,350 |
| django | pyrefly 1.5.2 | named | total | 96.10% | 3.42% | 0.47% | 67,346 |
| django | pyrefly 1.5.2 | named | definitions | 98.71% | 1.23% | 0.06% | 528 |
| django | pyrefly 1.5.2 | named | references | 95.27% | 4.12% | 0.61% | 66,818 |
| python-zulip-api | pyrefly 1.5.0 | all | total | 88.47% | 9.71% | 1.82% | 249 |
| python-zulip-api | pyrefly 1.5.0 | all | definitions | 98.97% | 1.03% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.0 | all | references | 85.66% | 12.03% | 2.31% | 224 |
| python-zulip-api | pyrefly 1.5.0 | named | total | 95.30% | 3.86% | 0.84% | 2,566 |
| python-zulip-api | pyrefly 1.5.0 | named | definitions | 98.97% | 1.03% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.0 | named | references | 94.21% | 4.70% | 1.09% | 2,541 |
| python-zulip-api | pyrefly 1.5.0, raw | all | total | 44.26% | 53.92% | 1.82% | 249 |
| python-zulip-api | pyrefly 1.5.0, raw | all | definitions | 34.66% | 65.34% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.0, raw | all | references | 46.83% | 50.86% | 2.31% | 224 |
| python-zulip-api | pyrefly 1.5.0, raw | named | total | 47.67% | 51.49% | 0.84% | 2,566 |
| python-zulip-api | pyrefly 1.5.0, raw | named | definitions | 34.66% | 65.34% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.0, raw | named | references | 51.50% | 47.42% | 1.09% | 2,541 |
| python-zulip-api | pyrefly 1.5.2 | all | total | 88.47% | 9.71% | 1.82% | 249 |
| python-zulip-api | pyrefly 1.5.2 | all | definitions | 98.97% | 1.03% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.2 | all | references | 85.66% | 12.03% | 2.31% | 224 |
| python-zulip-api | pyrefly 1.5.2 | named | total | 95.30% | 3.86% | 0.84% | 2,566 |
| python-zulip-api | pyrefly 1.5.2 | named | definitions | 98.97% | 1.03% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.2 | named | references | 94.21% | 4.70% | 1.09% | 2,541 |
| python-zulip-api | pyrefly 1.5.2, raw | all | total | 44.26% | 53.92% | 1.82% | 249 |
| python-zulip-api | pyrefly 1.5.2, raw | all | definitions | 34.66% | 65.34% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.2, raw | all | references | 46.83% | 50.86% | 2.31% | 224 |
| python-zulip-api | pyrefly 1.5.2, raw | named | total | 47.67% | 51.49% | 0.84% | 2,566 |
| python-zulip-api | pyrefly 1.5.2, raw | named | definitions | 34.66% | 65.34% | 0.00% | 25 |
| python-zulip-api | pyrefly 1.5.2, raw | named | references | 51.50% | 47.42% | 1.09% | 2,541 |
| thunderbird-accounts | pyrefly 1.5.0 | all | total | 77.38% | 13.97% | 8.64% | 615 |
| thunderbird-accounts | pyrefly 1.5.0 | all | definitions | 99.08% | 0.91% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.0 | all | references | 71.97% | 17.23% | 10.80% | 582 |
| thunderbird-accounts | pyrefly 1.5.0 | named | total | 96.52% | 2.55% | 0.94% | 7,080 |
| thunderbird-accounts | pyrefly 1.5.0 | named | definitions | 99.08% | 0.91% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.0 | named | references | 95.67% | 3.09% | 1.24% | 7,047 |
| thunderbird-accounts | pyrefly 1.5.0, raw | all | total | 33.58% | 57.77% | 8.64% | 615 |
| thunderbird-accounts | pyrefly 1.5.0, raw | all | definitions | 35.35% | 64.64% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.0, raw | all | references | 33.14% | 56.06% | 10.80% | 582 |
| thunderbird-accounts | pyrefly 1.5.0, raw | named | total | 41.86% | 57.21% | 0.94% | 7,080 |
| thunderbird-accounts | pyrefly 1.5.0, raw | named | definitions | 35.35% | 64.64% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.0, raw | named | references | 44.02% | 54.74% | 1.24% | 7,047 |
| thunderbird-accounts | pyrefly 1.5.2 | all | total | 77.38% | 13.97% | 8.64% | 616 |
| thunderbird-accounts | pyrefly 1.5.2 | all | definitions | 99.08% | 0.91% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.2 | all | references | 71.97% | 17.23% | 10.80% | 583 |
| thunderbird-accounts | pyrefly 1.5.2 | named | total | 96.52% | 2.55% | 0.94% | 7,081 |
| thunderbird-accounts | pyrefly 1.5.2 | named | definitions | 99.08% | 0.91% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.2 | named | references | 95.67% | 3.09% | 1.24% | 7,048 |
| thunderbird-accounts | pyrefly 1.5.2, raw | all | total | 33.58% | 57.77% | 8.64% | 616 |
| thunderbird-accounts | pyrefly 1.5.2, raw | all | definitions | 35.35% | 64.64% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.2, raw | all | references | 33.14% | 56.06% | 10.80% | 583 |
| thunderbird-accounts | pyrefly 1.5.2, raw | named | total | 41.86% | 57.21% | 0.94% | 7,081 |
| thunderbird-accounts | pyrefly 1.5.2, raw | named | definitions | 35.35% | 64.64% | 0.01% | 33 |
| thunderbird-accounts | pyrefly 1.5.2, raw | named | references | 44.02% | 54.74% | 1.24% | 7,048 |
| sygnal | pyrefly 1.5.0 | all | total | 86.16% | 11.38% | 2.46% | 24 |
| sygnal | pyrefly 1.5.0 | all | definitions | 99.26% | 0.74% | 0.00% | 8 |
| sygnal | pyrefly 1.5.0 | all | references | 82.74% | 14.15% | 3.10% | 16 |
| sygnal | pyrefly 1.5.0 | named | total | 95.75% | 3.69% | 0.56% | 758 |
| sygnal | pyrefly 1.5.0 | named | definitions | 99.26% | 0.74% | 0.00% | 8 |
| sygnal | pyrefly 1.5.0 | named | references | 94.71% | 4.56% | 0.73% | 750 |
| sygnal | pyrefly 1.5.2 | all | total | 86.16% | 11.38% | 2.46% | 24 |
| sygnal | pyrefly 1.5.2 | all | definitions | 99.26% | 0.74% | 0.00% | 8 |
| sygnal | pyrefly 1.5.2 | all | references | 82.74% | 14.15% | 3.10% | 16 |
| sygnal | pyrefly 1.5.2 | named | total | 95.75% | 3.69% | 0.56% | 758 |
| sygnal | pyrefly 1.5.2 | named | definitions | 99.26% | 0.74% | 0.00% | 8 |
| sygnal | pyrefly 1.5.2 | named | references | 94.71% | 4.56% | 0.73% | 750 |

## Adjustments

For these repositories, the row of the bar compares after the adjustments below. The row "raw" in the table compares without them.

| Repository | Adjustment | Named same, raw | Named same, adjusted |
| --- | --- | ---: | ---: |
| zulip | class 5, project package: scip-python `scip-python python . .`, pyrefly `scip-python python zulip-server 0.1.0`; both compare as `. .` | 41.39% | 96.68% |
| python-zulip-api | class 7, search roots below the checkout: scip_diff removes the scip-python module prefixes `packaged_helloworld.`, `zulip.`, `zulip_bots.`, `zulip_botserver.` | 47.67% | 95.30% |
| thunderbird-accounts | class 7, search roots below the checkout: scip_diff removes the scip-python module prefixes `pulumi.`, `src.` | 41.86% | 96.52% |

## pyrefly 1.5.2 against pyrefly 1.5.0

| Repository | Same | Different | Missing | Extra |
| --- | ---: | ---: | ---: | ---: |
| zulip | 100.00% | 0.00% | 0.00% | 0 |
| django | 100.00% | 0.00% | 0.00% | 0 |
| python-zulip-api | 100.00% | 0.00% | 0.00% | 0 |
| thunderbird-accounts | 100.00% | 0.00% | 0.00% | 1 |
| sygnal | 100.00% | 0.00% | 0.00% | 0 |

## Classes of differences against scip-python

The cause classes of `scip_diff --causes python`, summed over the document languages, with the class of ADR-078 decision 7 where the cause class gives it. The samples in the diff output of each run name the cases of the other classes.

### zulip, pyrefly 1.5.0

Fallback locals: scip-python 75,991, pyrefly 34,252.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 46,900 |
| missing | fallback-local | 1. fallback local | 28,848 |
| different | nested function in descriptor | 2. nested function | 5,323 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 4,804 |
| different | doubled name | 3. error of scip-python | 2,064 |
| extra | fallback-local | 1. fallback local | 1,834 |
| different | same module, descriptor | not classed | 1,147 |
| missing | global | not classed | 1,074 |
| extra | global | not classed | 1,068 |
| different | same name, other module | not classed | 1,005 |
| missing | local | not classed | 635 |
| different | other | not classed | 613 |
| missing | stdlib | not classed | 431 |
| different | same descriptors, package | not classed | 322 |
| extra | stdlib | not classed | 292 |
| extra | local | not classed | 168 |
| different | global -> local | not classed | 28 |
| different | local/local | not classed | 1 |

### zulip, pyrefly 1.5.2

Fallback locals: scip-python 75,991, pyrefly 34,252.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 46,900 |
| missing | fallback-local | 1. fallback local | 28,848 |
| different | nested function in descriptor | 2. nested function | 5,323 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 4,804 |
| different | doubled name | 3. error of scip-python | 2,064 |
| extra | fallback-local | 1. fallback local | 1,834 |
| different | same module, descriptor | not classed | 1,147 |
| missing | global | not classed | 1,074 |
| extra | global | not classed | 1,068 |
| different | same name, other module | not classed | 1,005 |
| missing | local | not classed | 635 |
| different | other | not classed | 613 |
| missing | stdlib | not classed | 431 |
| different | same descriptors, package | not classed | 322 |
| extra | stdlib | not classed | 292 |
| extra | local | not classed | 168 |
| different | global -> local | not classed | 28 |
| different | local/local | not classed | 1 |

### django, pyrefly 1.5.0

Fallback locals: scip-python 80,171, pyrefly 2,895.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 60,468 |
| missing | fallback-local | 1. fallback local | 19,687 |
| different | same module, descriptor | not classed | 8,051 |
| different | same name, other module | not classed | 4,876 |
| different | nested function in descriptor | 2. nested function | 4,536 |
| extra | global | not classed | 3,973 |
| different | other | not classed | 2,654 |
| extra | stdlib | not classed | 2,379 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 2,132 |
| missing | global | not classed | 1,481 |
| missing | stdlib | not classed | 1,382 |
| different | same descriptors, package | not classed | 1,101 |
| different | doubled name | 3. error of scip-python | 624 |
| extra | local | not classed | 511 |
| missing | local | not classed | 468 |
| different | local/local | not classed | 61 |
| different | global -> local | not classed | 51 |
| extra | fallback-local | 1. fallback local | 15 |
| different | local -> global | not classed | 1 |

### django, pyrefly 1.5.2

Fallback locals: scip-python 80,171, pyrefly 2,895.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 60,468 |
| missing | fallback-local | 1. fallback local | 19,687 |
| different | same module, descriptor | not classed | 8,051 |
| different | same name, other module | not classed | 4,876 |
| different | nested function in descriptor | 2. nested function | 4,536 |
| extra | global | not classed | 3,973 |
| different | other | not classed | 2,654 |
| extra | stdlib | not classed | 2,379 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 2,132 |
| missing | global | not classed | 1,481 |
| missing | stdlib | not classed | 1,382 |
| different | same descriptors, package | not classed | 1,101 |
| different | doubled name | 3. error of scip-python | 624 |
| extra | local | not classed | 511 |
| missing | local | not classed | 468 |
| different | local/local | not classed | 61 |
| different | global -> local | not classed | 51 |
| extra | fallback-local | 1. fallback local | 15 |
| different | local -> global | not classed | 1 |

### python-zulip-api, pyrefly 1.5.0

Fallback locals: scip-python 2,719, pyrefly 591.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 2,317 |
| different | same name, other module | not classed | 476 |
| missing | fallback-local | 1. fallback local | 394 |
| different | doubled name | 3. error of scip-python | 292 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 205 |
| different | nested function in descriptor | 2. nested function | 165 |
| extra | global | not classed | 164 |
| missing | local | not classed | 133 |
| different | other | not classed | 124 |
| missing | global | not classed | 98 |
| missing | stdlib | not classed | 64 |
| extra | stdlib | not classed | 62 |
| different | same descriptors, package | not classed | 56 |
| different | same module, descriptor | not classed | 39 |
| extra | local | not classed | 17 |
| extra | fallback-local | 1. fallback local | 6 |

### python-zulip-api, pyrefly 1.5.2

Fallback locals: scip-python 2,719, pyrefly 591.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 2,317 |
| different | same name, other module | not classed | 476 |
| missing | fallback-local | 1. fallback local | 394 |
| different | doubled name | 3. error of scip-python | 292 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 205 |
| different | nested function in descriptor | 2. nested function | 165 |
| extra | global | not classed | 164 |
| missing | local | not classed | 133 |
| different | other | not classed | 124 |
| missing | global | not classed | 98 |
| missing | stdlib | not classed | 64 |
| extra | stdlib | not classed | 62 |
| different | same descriptors, package | not classed | 56 |
| different | same module, descriptor | not classed | 39 |
| extra | local | not classed | 17 |
| extra | fallback-local | 1. fallback local | 6 |

### thunderbird-accounts, pyrefly 1.5.0

Fallback locals: scip-python 10,766, pyrefly 4,811.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 6,465 |
| missing | fallback-local | 1. fallback local | 4,277 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 591 |
| extra | fallback-local | 1. fallback local | 395 |
| missing | global | not classed | 250 |
| different | nested function in descriptor | 2. nested function | 145 |
| extra | global | not classed | 131 |
| different | same name, other module | not classed | 109 |
| different | same module, descriptor | not classed | 96 |
| different | other | not classed | 87 |
| missing | local | not classed | 78 |
| missing | stdlib | not classed | 78 |
| extra | stdlib | not classed | 72 |
| different | doubled name | 3. error of scip-python | 62 |
| extra | local | not classed | 17 |
| different | same descriptors, package | not classed | 12 |
| different | local/local | not classed | 2 |
| different | global -> local | not classed | 1 |

### thunderbird-accounts, pyrefly 1.5.2

Fallback locals: scip-python 10,766, pyrefly 4,811.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 6,465 |
| missing | fallback-local | 1. fallback local | 4,277 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 591 |
| extra | fallback-local | 1. fallback local | 395 |
| missing | global | not classed | 250 |
| different | nested function in descriptor | 2. nested function | 145 |
| extra | global | not classed | 132 |
| different | same name, other module | not classed | 109 |
| different | same module, descriptor | not classed | 96 |
| different | other | not classed | 87 |
| missing | local | not classed | 78 |
| missing | stdlib | not classed | 78 |
| extra | stdlib | not classed | 72 |
| different | doubled name | 3. error of scip-python | 62 |
| extra | local | not classed | 17 |
| different | same descriptors, package | not classed | 12 |
| different | local/local | not classed | 2 |
| different | global -> local | not classed | 1 |

### sygnal, pyrefly 1.5.0

Fallback locals: scip-python 912, pyrefly 586.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 734 |
| missing | fallback-local | 1. fallback local | 178 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 161 |
| different | same name, other module | not classed | 44 |
| different | nested function in descriptor | 2. nested function | 31 |
| missing | global | not classed | 30 |
| different | doubled name | 3. error of scip-python | 29 |
| different | other | not classed | 26 |
| extra | stdlib | not classed | 13 |
| missing | stdlib | not classed | 10 |
| different | same module, descriptor | not classed | 7 |
| extra | global | not classed | 6 |
| missing | local | not classed | 6 |
| different | same descriptors, package | not classed | 4 |
| extra | local | not classed | 3 |
| extra | fallback-local | 1. fallback local | 2 |

### sygnal, pyrefly 1.5.2

Fallback locals: scip-python 912, pyrefly 586.

| Outcome | Cause class | Decision 7 class | Occurrences |
| --- | --- | --- | ---: |
| different | fallback-local -> symbol | 1. fallback local | 734 |
| missing | fallback-local | 1. fallback local | 178 |
| different | symbol -> fallback-local | 6. unresolved import (pyrefly local) | 161 |
| different | same name, other module | not classed | 44 |
| different | nested function in descriptor | 2. nested function | 31 |
| missing | global | not classed | 30 |
| different | doubled name | 3. error of scip-python | 29 |
| different | other | not classed | 26 |
| extra | stdlib | not classed | 13 |
| missing | stdlib | not classed | 10 |
| different | same module, descriptor | not classed | 7 |
| extra | global | not classed | 6 |
| missing | local | not classed | 6 |
| different | same descriptors, package | not classed | 4 |
| extra | local | not classed | 3 |
| extra | fallback-local | 1. fallback local | 2 |

## Repositories

| Repository | Source | Commit |
| --- | --- | --- |
| zulip | [zulip/zulip](https://github.com/zulip/zulip) | `f6470bb378888dc5f274aafd426ee79880550dc5` |
| django | [django/django](https://github.com/django/django) | `7028aa69a2319c1898a025815c5b7871d462fc3d` |
| python-zulip-api | [zulip/python-zulip-api](https://github.com/zulip/python-zulip-api) | `b172347594a4634517f925f9e30522fe987dbb9c` |
| thunderbird-accounts | [thunderbird/thunderbird-accounts](https://github.com/thunderbird/thunderbird-accounts) | `6284f2ce4f4e863d472cb764587222b60c89955d` |
| sygnal | [element-hq/sygnal](https://github.com/element-hq/sygnal) | `77630cff61fc9664cad3a2041c756aa94b90f60b` |
