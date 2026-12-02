# scip-tsrs benchmarks

These benchmarks compare scip-tsrs with `@sourcegraph/scip-typescript` 0.6.2 on large public repositories ([ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md), decisions 5 and 7; [CTX-1833](https://linear.app/ctxpipe/issue/CTX-1833)). They give the peak RSS, the wall time, the CPU time, the index size, the counts, and the result at fixed memory limits.

The values are from 2026-12-01, scip-tsrs of commit `ca89a57c0` (#1267; the runner commit `4a68214f5` changes only `bench/`). MB is 1,000,000 bytes.

## Summary

| Repository | Indexer | Smallest limit that passes | Peak RSS (MB) | Wall time (s) | CPU time (s) |
| --- | --- | --- | ---: | ---: | ---: |
| vscode `src` | scip-tsrs | 4 GB | 3,571 to 3,585 | 41.7 to 47.2 | 44.3 to 49.3 |
| | scip-typescript | none with the heap of codesearch; 32 GB with a 16,000 MB heap | 12,587 / 13,538 | 278.6 / 284.1 | 389.0 / 364.5 |
| next.js `packages/next` | scip-tsrs | 2 GB | 196 | 1.7 to 1.9 | 1.9 to 2.0 |
| | scip-typescript | 4 GB | 900 to 965 | 11.2 to 12.3 | 16.9 to 18.3 |
| typescript `src` | scip-tsrs | 2 GB | 198 to 210 | 2.5 to 2.9 | 3.3 to 3.5 |
| | scip-typescript | 2 GB | 837 to 1,532 | 15.0 to 20.7 | 22.5 to 42.2 |
| tanstack-query (`--pnpm-workspaces`) | scip-tsrs | 2 GB | 106 to 122 | 4.7 to 8.8 | 5.4 to 8.8 |
| | scip-typescript | 2 GB | 685 to 1,191 | 19.3 to 29.6 | 29.6 to 41.1 |

The ranges include the two runs at each limit where the indexer passes. For vscode, scip-typescript has only the two runs at 32 GB.

- **vscode `src`.** scip-tsrs indexes it at 4 GB, 8 GB and 32 GB, with a peak RSS of about 3.58 GB. At 2 GB, the kernel stops it at the limit after about 7 s. scip-typescript with the heap of codesearch stops at the Node heap limit at 2 GB, 4 GB and 8 GB (heap 512 MB, 1,356 MB and 4,633 MB). With a 16,000 MB heap it indexes vscode with 12.6 GB to 13.5 GB, in about 280 s. scip-tsrs uses about a quarter of that memory, a sixth of the wall time and an eighth of the CPU time.
- **The other projects.** At the same limit, scip-tsrs uses 4 to 10 times less peak RSS than scip-typescript, and 3 to 8 times less wall time. scip-typescript does not index next.js at 2 GB: codesearch gives it a heap of 512 MB there, and the Node heap is full after about 15 s. The peak RSS of scip-tsrs does not change with the limit. The peak RSS of scip-typescript grows with its heap, because Node collects garbage less often with a larger heap.
- **The 2 GB limit.** The heap of codesearch at 2 GB is the minimum, 512 MB. typescript and tanstack-query pass with that heap, because each of their projects is small. scip-typescript then uses more CPU time (about 40 s, against 23 s to 30 s at 8 GB), because Node collects garbage more often.
- **The counts.** Both indexers write the same documents, except the 50 `.svelte` files of tanstack-query: scip-tsrs does not index Svelte (ADR-077 decision 6). The occurrence counts are equal on typescript, and within 0.1% on vscode and next.js. The symbol counts are equal on vscode and typescript. The occurrences by symbol are the work of the parity harness ([CTX-1832](https://linear.app/ctxpipe/issue/CTX-1832)), not of these benchmarks.
- **The index size.** The scip-tsrs index is larger (vscode 1,215 MB against 1,114 MB). It has the additions of ADR-077 decision 9, which 0.6.2 does not write: `display_name`, `enclosing_symbol` of the local symbols, and `external_symbols`.
- **The memory target of ADR-077 decision 5.** vscode `src`, the largest known project, needs a container limit of 4 GB with scip-tsrs. #1267 measured 3.85 GB on macOS with `/usr/bin/time -l`. macOS and Linux count the RSS differently, so that value and the 3.58 GB of the Linux container are not directly comparable.

## Results

The command `bench/run.sh --results ~/.cache/ctxpipe-scip-tsrs/bench` made all the values below, when `bench/repos.tsv` had only these four repositories (`--repos vscode,next.js,typescript,tanstack-query` now gives the same set). They are in `report.md` of the folder `20261201-141521-4a68214f5680` in that folder. Each run is this command, with the values of the run:

```sh
docker run --rm --network none --memory <limit> --memory-swap <limit> \
  -v scip-tsrs-bench-src:/src:ro -v scip-tsrs-bench-out-<folder>:/out -v <results>/<folder>/runs:/results \
  -w /src/<name>-<commit> [-e NODE_OPTIONS=--max-old-space-size=<heap>] scip-tsrs-bench:<commit> \
  python3 /usr/local/bin/measure.py /results/<id>.measure.json \
  <scip-tsrs|scip-typescript> index --output /out/<id>.scip <arguments of repos.tsv>
```

Only scip-typescript gets `NODE_OPTIONS`. `<id>` is `<name>.<indexer>.<limit>.<run>`.

### Values at the 32 GB limit

Each cell gives run 1 / run 2. A count has one value when both runs have the same value.

| Repository | Indexer | Heap (MB) | Result | Wall time (s) | CPU time (s) | Peak RSS (MB) | Index size (MB) | Documents | Occurrences | Symbols | External symbols |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| next.js | scip-tsrs | — | indexed | 1.7 / 1.8 | 1.9 / 1.9 | 196 / 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-typescript | 16000 | indexed | 11.5 / 11.6 | 17.2 / 17.2 | 948 / 945 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| tanstack-query | scip-tsrs | — | indexed | 4.8 / 4.7 | 6.5 / 8.0 | 122 / 111 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-typescript | 16000 | indexed | 19.3 / 19.6 | 29.6 / 30.1 | 1,191 / 1,086 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| typescript | scip-tsrs | — | indexed | 2.7 / 2.8 | 3.4 / 3.4 | 208 / 206 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-typescript | 16000 | indexed | 17.6 / 16.0 | 22.5 / 24.5 | 1,499 / 1,502 | 46 | 600 | 568,032 | 100,527 | 0 |
| vscode | scip-tsrs | — | indexed | 47.0 / 44.3 | 49.3 / 46.5 | 3,584 / 3,585 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-typescript | 16000 | indexed | 278.6 / 284.1 | 389.0 / 364.5 | 12,587 / 13,538 | 1,114 | 12,350 | 9,739,230 | 1,845,919 | 0 |

### Results at each memory limit

Each cell gives the result and the peak RSS in MB of run 1 / run 2.

| Repository | Indexer | 2 GB | 4 GB | 8 GB | 32 GB |
| --- | --- | --- | --- | --- | --- |
| next.js | scip-tsrs | indexed, 196 / indexed, 196 | indexed, 196 / indexed, 196 | indexed, 196 / indexed, 196 | indexed, 196 / indexed, 196 |
| next.js | scip-typescript | Node heap full, 708 / Node heap full, 715 | indexed, 900 / indexed, 921 | indexed, 965 / indexed, 944 | indexed, 948 / indexed, 945 |
| tanstack-query | scip-tsrs | indexed, 106 / indexed, 107 | indexed, 107 / indexed, 107 | indexed, 113 / indexed, 109 | indexed, 122 / indexed, 111 |
| tanstack-query | scip-typescript | indexed, 685 / indexed, 705 | indexed, 840 / indexed, 786 | indexed, 1,096 / indexed, 1,063 | indexed, 1,191 / indexed, 1,086 |
| typescript | scip-tsrs | indexed, 203 / indexed, 208 | indexed, 206 / indexed, 210 | indexed, 205 / indexed, 198 | indexed, 208 / indexed, 206 |
| typescript | scip-typescript | indexed, 837 / indexed, 842 | indexed, 1,181 / indexed, 1,196 | indexed, 1,532 / indexed, 1,524 | indexed, 1,499 / indexed, 1,502 |
| vscode | scip-tsrs | killed at the limit, 2,146 / killed at the limit, 2,147 | indexed, 3,576 / indexed, 3,571 | indexed, 3,579 / indexed, 3,582 | indexed, 3,584 / indexed, 3,585 |
| vscode | scip-typescript | Node heap full, 693 / Node heap full, 686 | Node heap full, 1,603 / Node heap full, 1,610 | Node heap full, 5,099 / Node heap full, 5,099 | indexed, 12,587 / indexed, 13,538 |

### All runs

| Repository | Indexer | Limit | Heap (MB) | Run | Result | Exit | Wall time (s) | CPU time (s) | Peak RSS (MB) | Index size (MB) | Documents | Occurrences | Symbols | External symbols |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| next.js | scip-tsrs | 2 GB | — | 1 | indexed | 0 | 1.9 | 2.0 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 2 GB | — | 2 | indexed | 0 | 1.8 | 1.9 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 4 GB | — | 1 | indexed | 0 | 1.8 | 2.0 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 4 GB | — | 2 | indexed | 0 | 1.9 | 2.0 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 8 GB | — | 1 | indexed | 0 | 1.8 | 1.9 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 8 GB | — | 2 | indexed | 0 | 1.9 | 2.0 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 32 GB | — | 1 | indexed | 0 | 1.7 | 1.9 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-tsrs | 32 GB | — | 2 | indexed | 0 | 1.8 | 1.9 | 196 | 49 | 1,786 | 402,353 | 87,545 | 1,183 |
| next.js | scip-typescript | 2 GB | 512 | 1 | Node heap full | -6 | 15.4 | 38.0 | 708 | — | — | — | — | — |
| next.js | scip-typescript | 2 GB | 512 | 2 | Node heap full | -6 | 15.0 | 35.9 | 715 | — | — | — | — | — |
| next.js | scip-typescript | 4 GB | 1356 | 1 | indexed | 0 | 11.6 | 18.2 | 900 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| next.js | scip-typescript | 4 GB | 1356 | 2 | indexed | 0 | 12.3 | 18.3 | 921 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| next.js | scip-typescript | 8 GB | 4633 | 1 | indexed | 0 | 11.2 | 16.9 | 965 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| next.js | scip-typescript | 8 GB | 4633 | 2 | indexed | 0 | 11.9 | 17.0 | 944 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| next.js | scip-typescript | 32 GB | 16000 | 1 | indexed | 0 | 11.5 | 17.2 | 948 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| next.js | scip-typescript | 32 GB | 16000 | 2 | indexed | 0 | 11.6 | 17.2 | 945 | 44 | 1,786 | 402,386 | 87,544 | 0 |
| tanstack-query | scip-tsrs | 2 GB | — | 1 | indexed | 0 | 8.8 | 8.8 | 106 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 2 GB | — | 2 | indexed | 0 | 4.8 | 6.8 | 107 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 4 GB | — | 1 | indexed | 0 | 5.3 | 5.4 | 107 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 4 GB | — | 2 | indexed | 0 | 4.9 | 8.2 | 107 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 8 GB | — | 1 | indexed | 0 | 5.2 | 6.1 | 113 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 8 GB | — | 2 | indexed | 0 | 5.1 | 7.0 | 109 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 32 GB | — | 1 | indexed | 0 | 4.8 | 6.5 | 122 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-tsrs | 32 GB | — | 2 | indexed | 0 | 4.7 | 8.0 | 111 | 33 | 2,070 | 303,557 | 82,188 | 671 |
| tanstack-query | scip-typescript | 2 GB | 512 | 1 | indexed | 0 | 29.6 | 41.1 | 685 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 2 GB | 512 | 2 | indexed | 0 | 22.3 | 38.6 | 705 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 4 GB | 1356 | 1 | indexed | 0 | 23.6 | 32.7 | 840 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 4 GB | 1356 | 2 | indexed | 0 | 21.2 | 34.1 | 786 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 8 GB | 4633 | 1 | indexed | 0 | 21.7 | 29.8 | 1,096 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 8 GB | 4633 | 2 | indexed | 0 | 19.7 | 30.3 | 1,063 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 32 GB | 16000 | 1 | indexed | 0 | 19.3 | 29.6 | 1,191 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| tanstack-query | scip-typescript | 32 GB | 16000 | 2 | indexed | 0 | 19.6 | 30.1 | 1,086 | 29 | 2,120 | 305,962 | 82,836 | 0 |
| typescript | scip-tsrs | 2 GB | — | 1 | indexed | 0 | 2.5 | 3.4 | 203 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 2 GB | — | 2 | indexed | 0 | 2.8 | 3.5 | 208 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 4 GB | — | 1 | indexed | 0 | 2.6 | 3.4 | 206 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 4 GB | — | 2 | indexed | 0 | 2.8 | 3.3 | 210 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 8 GB | — | 1 | indexed | 0 | 2.9 | 3.4 | 205 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 8 GB | — | 2 | indexed | 0 | 2.5 | 3.3 | 198 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 32 GB | — | 1 | indexed | 0 | 2.7 | 3.4 | 208 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-tsrs | 32 GB | — | 2 | indexed | 0 | 2.8 | 3.4 | 206 | 51 | 600 | 568,032 | 100,527 | 6,615 |
| typescript | scip-typescript | 2 GB | 512 | 1 | indexed | 0 | 19.5 | 40.7 | 837 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 2 GB | 512 | 2 | indexed | 0 | 20.7 | 42.2 | 842 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 4 GB | 1356 | 1 | indexed | 0 | 16.2 | 25.3 | 1,181 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 4 GB | 1356 | 2 | indexed | 0 | 15.0 | 23.1 | 1,196 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 8 GB | 4633 | 1 | indexed | 0 | 16.8 | 24.8 | 1,532 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 8 GB | 4633 | 2 | indexed | 0 | 15.3 | 22.9 | 1,524 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 32 GB | 16000 | 1 | indexed | 0 | 17.6 | 22.5 | 1,499 | 46 | 600 | 568,032 | 100,527 | 0 |
| typescript | scip-typescript | 32 GB | 16000 | 2 | indexed | 0 | 16.0 | 24.5 | 1,502 | 46 | 600 | 568,032 | 100,527 | 0 |
| vscode | scip-tsrs | 2 GB | — | 1 | killed at the limit | -9 | 7.4 | 10.0 | 2,146 | — | — | — | — | — |
| vscode | scip-tsrs | 2 GB | — | 2 | killed at the limit | -9 | 6.9 | 9.7 | 2,147 | — | — | — | — | — |
| vscode | scip-tsrs | 4 GB | — | 1 | indexed | 0 | 46.7 | 48.8 | 3,576 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-tsrs | 4 GB | — | 2 | indexed | 0 | 41.7 | 44.3 | 3,571 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-tsrs | 8 GB | — | 1 | indexed | 0 | 47.2 | 49.0 | 3,579 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-tsrs | 8 GB | — | 2 | indexed | 0 | 43.3 | 46.0 | 3,582 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-tsrs | 32 GB | — | 1 | indexed | 0 | 47.0 | 49.3 | 3,584 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-tsrs | 32 GB | — | 2 | indexed | 0 | 44.3 | 46.5 | 3,585 | 1,215 | 12,350 | 9,730,925 | 1,845,919 | 3,547 |
| vscode | scip-typescript | 2 GB | 512 | 1 | Node heap full | -6 | 3.1 | 7.5 | 693 | — | — | — | — | — |
| vscode | scip-typescript | 2 GB | 512 | 2 | Node heap full | -6 | 3.2 | 7.4 | 686 | — | — | — | — | — |
| vscode | scip-typescript | 4 GB | 1356 | 1 | Node heap full | -6 | 8.7 | 16.6 | 1,603 | — | — | — | — | — |
| vscode | scip-typescript | 4 GB | 1356 | 2 | Node heap full | -6 | 7.2 | 17.1 | 1,610 | — | — | — | — | — |
| vscode | scip-typescript | 8 GB | 4633 | 1 | Node heap full | -6 | 23.3 | 49.1 | 5,099 | — | — | — | — | — |
| vscode | scip-typescript | 8 GB | 4633 | 2 | Node heap full | -6 | 22.5 | 49.4 | 5,099 | — | — | — | — | — |
| vscode | scip-typescript | 32 GB | 16000 | 1 | indexed | 0 | 278.6 | 389.0 | 12,587 | 1,114 | 12,350 | 9,739,230 | 1,845,919 | 0 |
| vscode | scip-typescript | 32 GB | 16000 | 2 | indexed | 0 | 284.1 | 364.5 | 13,538 | 1,114 | 12,350 | 9,739,230 | 1,845,919 | 0 |

- tanstack-query, scip-typescript: 50 of the documents are `.svelte` files.

## Method

### The repositories

`bench/repos.tsv` gives each repository, its commit and the arguments of the run. The script downloads each repository as a GitHub tarball at the commit. It installs no dependencies, as codesearch does not install them. Thus both indexers see the same missing packages.

| Name | Repository | Commit | Project |
| --- | --- | --- | --- |
| vscode | microsoft/vscode | `5b559f54b08a9ba295c1411b1025dd05a6b38f9e` | `src/tsconfig.json` |
| next.js | vercel/next.js | `5b4dd059cf1bcb92c89f504398ae71b40d2269b7` | `packages/next/tsconfig.json` |
| typescript | microsoft/TypeScript | `050880ce59e30b356b686bd3144efe24f875ebc8` (tag `v6.0.3`) | `src/tsconfig.json` |
| tanstack-query | TanStack/query | `e7916a9e2eb695531fe3aa7bc9983e3bc734889a` | `--pnpm-workspaces` |

- vscode and next.js have the commits of the spike ([CTX-1827](https://linear.app/ctxpipe/issue/CTX-1827)). Thus you can compare the values with the spike and with the pull requests of [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830).
- typescript is the TypeScript 6.0.3 release, the compiler that scip-typescript 0.6.2 uses. The `main` branch of microsoft/TypeScript is now the Go port, which has no `src/tsconfig.json`. `src/tsconfig.json` is a solution config: it has no files, and it refers to 13 projects. Both indexers follow the references.
- tanstack-query is a pnpm monorepo with 207 workspaces (`packages/*`, `integrations/*/*` and the examples). The run gives `--pnpm-workspaces`, and both indexers list the workspaces with `pnpm ls`. 168 workspaces have a project that the indexers index. 33 have no `tsconfig.json`. The configs of some examples extend a package that is not installed (for example `@tsconfig/svelte`). Both indexers report the same config errors for these projects and continue.

### The indexers

- **scip-tsrs**: built from the source of the commit in a container (`cargo build --release --locked`, Rust 1.100.0 of `rust-toolchain.toml`, Linux arm64). The first stage of `bench/runner.Dockerfile` builds it.
- **scip-typescript 0.6.2**: the npm package, on Node 26.13.1, the Node image of `apps/codesearch/Dockerfile`.
- **The command line of codesearch.** codesearch (`runTypeScriptIndexer` in `apps/codesearch/src/domain/indexing/scipIndexers.ts`) runs `scip-typescript index --output <file> <tsconfig>` for each project, in the checkout. Both indexers get this command line: `<indexer> index --output <file> <arguments of repos.tsv>`.
- **The Node heap of codesearch.** codesearch gives scip-typescript `NODE_OPTIONS=--max-old-space-size=<heap>`. `nodeIndexerHeapMb` calculates the heap from the memory limit of the container. The script uses the same calculation for each limit:
  1. Start with 80% of the limit.
  2. Subtract 1,024 MB, then 640 MB for each other indexer process (2 processes by default, thus 1 other), then 256 MB.
  3. Use at least 512 MB and at most 8,192 MB.

  At the largest limit (32 GB), the script gives scip-typescript a heap of 16,000 MB, as the spike did (codesearch would give 8,192 MB). This run is not a codesearch configuration. It shows the values of scip-typescript on vscode, which does not complete with the heap of codesearch at any limit.
- The default `--max-file-byte-size` is 1 MB in both indexers. Thus both indexers skip `src/compiler/checker.ts` of TypeScript (3.2 MB), as codesearch does.

### The runs

- Each run is one indexer on one repository in a new Linux container: `docker run --network none --memory <limit> --memory-swap <limit>`. `--memory-swap` equal to `--memory` gives the container no swap. The checkout is read-only. The limits are 2 GB, 4 GB, 8 GB and 32 GB. In a `docker` limit and in a Node heap, 1 GB is 1,024 × 1,024 × 1,024 bytes; thus the 2 GB limit is 2,147 MB in the tables.
- The limit includes all the memory of the container. This is the indexer, `measure.py` (about 10 MB), and the page cache of the files that the run reads and writes (for example the index). A codesearch container also counts these.
- `bench/measure.py` starts the indexer and waits for it with `wait4`. It records these values:
  - the exit code and the wall time;
  - the CPU time: the user time plus the system time of all threads;
  - the peak RSS: `ru_maxrss` of the indexer and its child processes.

  This is the method of `measure.py` of the pyrefly accuracy harness ([#1280](https://github.com/ctxpipe-ai/ctxpipe/pull/1280)), with the CPU time added.
- After a run with exit code 0, `bench/count.py` reads the index. It records the size, the documents, the occurrences, the symbols and the external symbols. A symbol is a `SymbolInformation` entry of a document. An external symbol is an entry of `Index.external_symbols`. `count.py` reads the protobuf wire format directly. It does not count the index of a run that failed.
- The script runs all combinations of repository, indexer and limit once, and then all of them a second time. It runs one container at a time.
- **The result** of a run is one of these:
  - `indexed`: exit code 0.
  - `killed at the limit`: the kernel stopped the indexer with signal 9 at the memory limit.
  - `Node heap full`: Node stopped at its heap limit (`heap out of memory` in the log).
  - `failed`, with the exit code.
- The checkouts are in a Docker volume, not in a host folder. A host folder in the Colima VM keeps a host file handle open for each file that the VM caches, and large checkouts can use all the file handles of the host.

### The machine

- Host: Apple M3 Ultra, 32 CPUs, 512 GiB memory, macOS 27.2.1.
- The runs: the default Colima VM on that host (Apple Virtualization), 16 CPUs, 64 GiB memory, Ubuntu 24.04.2, Linux 6.8.0-64-generic, aarch64, cgroup v2. A container gets all 16 CPUs and the memory limit of the run.
- Other agents used the host and the VM at the same time as the runs. Thus the wall times can change from run to run. The CPU times and the peak RSS change less. All values are from the Linux container; there are no native macOS runs.

## Run the benchmarks again

You need bash, curl, git and Docker (Linux arm64 or amd64, cgroup v2), with 32 GB of memory for the largest limit and about 10 GB of disk. Run from `packages/scip-tsrs`:

```sh
bench/run.sh --results ~/.cache/scip-tsrs-bench --repos vscode,next.js,typescript,tanstack-query
```

- The script builds the runner image from this checkout, downloads the tarballs, and does all the runs. Each start of the script writes a new folder `<date>-<time>-<commit>` in the results folder, with `machine.txt` and `report.md` (the tables of this file). Each run also writes `runs/<repository>.<indexer>.<limit>.<run>.{meta,measure,counts}.json` and its log in that folder.
- `bench/repos.tsv` also has the JavaScript repositories of the parity harness (`PARITY.md`). Without `--repos`, the script runs all of them.
- A smaller run: `--repos next.js --limits 8g --runs 1`. Other options: `--indexers`, and `--limits "<n>g[:<heap MB>] ..."` (the default is `"2g 4g 8g 32g:16000"`).
- The script uses the Docker of `DOCKER_HOST`, else the socket of the default Colima VM. It does not change the Docker context.
- The script makes two Docker volumes: `scip-tsrs-bench-src` (the checkouts, about 1 GB) and `scip-tsrs-bench-out-<folder>` (the index of the current run). It removes the second volume at the end, so that two starts at the same time do not share it. Remove `scip-tsrs-bench-src` with `docker volume rm` when you do not need it.
- The full run took 26 minutes on the machine above, after the image build (about 2 minutes) and the extraction of the tarballs into the volume (about 6 minutes).

### The pyrefly accuracy harness

The pyrefly accuracy harness of #1280 (`apps/codesearch/src/scipAccuracy/`) also runs indexers in a Linux container and measures them with a `measure.py`. It was not on `main` when this work started, so this package has its own small runner. To merge the two later, one `measure.py` with the CPU time can serve both. Also, the harness can give its runs a `--memory` limit, as `bench/run.sh` does.
