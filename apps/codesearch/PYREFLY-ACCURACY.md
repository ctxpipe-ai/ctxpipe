# pyrefly accuracy report: pyrefly 1.5.0

This file is written by `apps/codesearch/src/scipAccuracy/harness.ts` (ADR-078, decision 6). Do not edit it by hand.

- **Date:** 2026-12-01
- **Candidate:** pyrefly 1.5.0 (the pyrefly line of `apps/codesearch/release-assets.txt` in the checkout).
- **Pinned version:** none on the merge base, or the same as the candidate. The bar is the bar of the first switch: a named same share of at least 95% against scip-python on each repository, and no repository that scip-python indexes and pyrefly does not.
- **Oracle:** scip-python 0.6.8 with a 16,000 MB heap (`NODE_OPTIONS=--max-old-space-size=16000 scip-python index . --output <shard>`), the command line of codesearch before the switch.
- **pyrefly command line:** `/opt/pyrefly/pyrefly check --config <run config> --report-scip <shard> --skip-interpreter-query --python-version 3.11 --threads 1 --output-format omit-errors --progress-bar no`, from `preparePyreflyRun` (the same function as codesearch).
- **Environment:** a Linux container (ctxpipe-scip-accuracy-runner:4dcf2644310c) on the default Colima VM of an agent host (16 CPUs and 67290849280 bytes of memory, aarch64), not the bare host. Each run has no CPU or memory limit of its own, and the runs are one at a time.
- **Checkouts:** GitHub tarballs at the commits below, without `.git`. When `pyproject.toml` gives no version, a `git` stub of the runner image gives scip-python the version `.`: without an answer of `git`, scip-python stops with an error.

## Result: PASS

Each repository meets the bar.

## Accuracy and memory

Each share is against scip-python, as a share of the occurrences of scip-python. **Named** leaves out the fallback locals of scip-python (a `local N` with no definition in its document). The definition and reference columns are named same shares. Extra is a count of occurrences that only pyrefly has. A repository with a row "raw" has adjustments (see Adjustments): the bar uses the row above it.

| Repository | Indexer | Exit | Documents | Wall s | Peak RSS MiB | Same, all | Same, named | Different, named | Missing, named | Extra, named | Definitions | References |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| zulip | scip-python 0.6.8 | 0 | 2,017 | 75.2 | 3,360 |  |  |  |  |  |  |  |
| zulip | pyrefly 1.5.0 | 0 | 2,017 | 10.6 | 398 | 84.51% | 96.68% | 2.91% | 0.41% | 50,262 | 98.18% | 96.35% |
| zulip | pyrefly 1.5.0, raw | 0 | 2,017 | 10.6 | 398 | 36.20% | 41.39% | 58.21% | 0.41% | 50,262 | 46.70% | 40.20% |
| django | scip-python 0.6.8 | 0 | 2,941 | 117.4 | 4,567 |  |  |  |  |  |  |  |
| django | pyrefly 1.5.0 | 0 | 2,941 | 15.1 | 599 | 86.27% | 96.10% | 3.42% | 0.47% | 67,346 | 98.71% | 95.27% |
| python-zulip-api | scip-python 0.6.8 | 0 | 208 | 11.2 | 554 |  |  |  |  |  |  |  |
| python-zulip-api | pyrefly 1.5.0 | 0 | 208 | 1.5 | 117 | 88.47% | 95.30% | 3.86% | 0.84% | 2,566 | 98.97% | 94.21% |
| python-zulip-api | pyrefly 1.5.0, raw | 0 | 208 | 1.5 | 117 | 44.26% | 47.67% | 51.49% | 0.84% | 2,566 | 34.66% | 51.50% |
| thunderbird-accounts | scip-python 0.6.8 | 0 | 229 | 9.5 | 598 |  |  |  |  |  |  |  |
| thunderbird-accounts | pyrefly 1.5.0 | 0 | 229 | 1.4 | 107 | 77.38% | 96.52% | 2.55% | 0.94% | 7,080 | 99.08% | 95.67% |
| thunderbird-accounts | pyrefly 1.5.0, raw | 0 | 229 | 1.4 | 107 | 33.58% | 41.86% | 57.21% | 0.94% | 7,080 | 35.35% | 44.02% |
| sygnal | scip-python 0.6.8 | 0 | 39 | 5.5 | 335 |  |  |  |  |  |  |  |
| sygnal | pyrefly 1.5.0 | 0 | 39 | 0.3 | 77 | 86.16% | 95.75% | 3.69% | 0.56% | 758 | 99.26% | 94.71% |

## Adjustments

For these repositories, the row of the bar compares after the adjustments below. The row "raw" in the table compares without them.

| Repository | Adjustment | Named same, raw | Named same, adjusted |
| --- | --- | ---: | ---: |
| zulip | class 5, project package: scip-python `scip-python python . .`, pyrefly `scip-python python zulip-server 0.1.0`; both compare as `. .` | 41.39% | 96.68% |
| python-zulip-api | class 7, search roots below the checkout: the scip-python module prefixes `packaged_helloworld.`, `zulip.`, `zulip_bots.`, `zulip_botserver.` are removed | 47.67% | 95.30% |
| thunderbird-accounts | class 7, search roots below the checkout: the scip-python module prefixes `pulumi.`, `src.` are removed | 41.86% | 96.52% |

## Classes of differences (pyrefly 1.5.0 against scip-python)

The cause classes of `scip_diff --causes python`, summed over the document languages, with the class of ADR-078 decision 7 where the cause class gives it. The samples in the diff output of each run name the cases of the other classes.

### zulip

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

### django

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

### python-zulip-api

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

### thunderbird-accounts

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

### sygnal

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
