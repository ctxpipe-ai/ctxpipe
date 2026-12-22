# scip-tsrs parity with scip-typescript 0.6.2

This report compares the indexes of scip-tsrs with the indexes of `@sourcegraph/scip-typescript` 0.6.2 on public repositories at fixed commits ([ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md), decision 7; [CTX-1832](https://linear.app/ctxpipe/issue/CTX-1832)). It gives the occurrence counts by role, the result of `scip lint`, and each class of difference with its cause and examples.

The values are from 2026-12-01: `bench/run.sh --parity` on the scip-tsrs of this pull request, after the merge of `main` with CTX-1881. The host check of the final commit passes with the baseline of this report, so it gives the same differences. The raw results are in the folder `20261201-171923-7774079f2e73` of `~/.cache/ctxpipe-scip-tsrs/parity` on the agent host.

scip-typescript names another svelte version after each svelte release (5.59.2 on 2026-12-01, 5.61.0 on 2026-12-14, 5.63.0 on 2026-12-22), so the digests in `bench/parity-baseline.tsv` leave that version out ([CTX-2246](https://linear.app/ctxpipe/issue/CTX-2246)). With the version replaced by a placeholder, the 3,149 rows of the tanstack-query differences are the same on these three days (the first one: CTX-2051).

## Summary

- **All six repositories index with both indexers.** They have the same documents, except the 50 `.svelte` files of tanstack-query, which scip-tsrs does not index (decision 6).
- **Each difference matches a rule of a known class of decision 3.** The rules need evidence in the source text and the symbols (see "The rules of the classes"). No difference has an open class. The rules show where a difference is, not always why, so `bench/parity-baseline.tsv` also fixes the set of differences of each class: a new difference fails the harness, also in a known class.
- **The TypeScript repositories** have 98.87% (tanstack-query, with Svelte) to 100.00% (typescript) of the occurrences of 0.6.2 with the same symbol. next.js stays at 401,414 same, 923 different, 49 missing and 16 extra.
- **The JavaScript repositories** have more differences, as decision 3 (class 4) expects: preact 97.83% and webpack 77.05% the same. In webpack, 96,000 of the 158,000 differences are counter shifts of locals with no definition (class 3), 32,000 are CommonJS and JSDoc bindings (class 4), and 30,000 are references of 0.6.2 to locals of other files (class 2).
- **`scip lint`** finds no error of scip-tsrs that is a defect of its index. Each scip-tsrs message is one of four known lint classes (see "scip lint"). scip-tsrs has no global symbol without information (0.6.2: 1,308,000 in all) and no relationship to a symbol that the index does not have (0.6.2: 556).

## Run the harness

The parity harness is the benchmark runner of `bench/` with `--parity`. Run it on a host with Docker (the default Colima VM), cargo with the toolchain of `packages/scip-diff`, 32 GB of memory for the containers and about 15 GB of disk:

```sh
cd packages/scip-tsrs
bench/run.sh --parity --keep-indexes --results ~/.cache/ctxpipe-scip-tsrs/parity
```

- The script builds the runner image from the checkout (`bench/runner.Dockerfile`: scip-tsrs from source, Node and scip-typescript 0.6.2 as in the codesearch image). It runs each indexer once on each repository of `bench/repos.tsv`, in a container with a 32 GB limit, no network and a read-only checkout. scip-typescript gets a 16,000 MB heap. The command line is the command line of codesearch: `<indexer> index --output <file> <arguments>`.
- On the host, it runs `scip_diff` of `packages/scip-diff` with its defaults and `--differences`, and `scip lint` of the pinned scip (`scip-cli.txt`) on the index of each indexer. Then `bench/parity.py` writes `parity.md`: the tables and the classes of this report.
- `scip_diff` names a local by the range of its definition, so a local number of the visit order does not count as a difference. A difference is one occurrence: a key (document, range, role) where only one index has the symbol.
- `bench/parity_test.py` tests the rules of `parity.py` before the report.
- The script records the exit code of each `scip lint`. A lint that does not end normally (exit 0, or exit 1 with its messages) is a failed run.
- Both indexers are deterministic. Three runs (folders `20261201-152413-9405a0852154`, `20261201-154430-5be42f873704` and `20261201-171923-7774079f2e73`, the last one after the change of CTX-1881 on `main`) gave the same occurrence tables and the same differences (`scip_diff --differences`). Only the two lint counts that depend on the random order of `scip lint` changed.
- The script exits 1 when a run fails, when a difference has an open class, when the differences of a class and cause of a repository are not those of `bench/parity-baseline.tsv` (each row has the count and a digest of the differences), or when `scip lint` finds an error of scip-tsrs that is not a known lint class. Thus a new difference also fails when its class is known, and also when another difference of the same class goes away. A change of the differences on purpose (for example a tsrs upgrade, ADR-077 decision 4) copies the new rows from the end of `parity.md` to the baseline, and the review reads the change.
- The folder of each start keeps the outputs of `scip_diff` and `scip lint` (`parity/`) and `parity.md`. After a report that passes, the script deletes the indexes (`indexes/`, 2.6 GB with vscode), unless you give `--keep-indexes`. The indexes of a failed report stay for the diagnosis. Remove old folders when you do not need them.
- `factory check` runs `bench/run.sh --parity` as the host check `build:scip-tsrs-parity:packages/scip-tsrs/bench/run.sh` when the indexer, its pins, the harness or `packages/scip-diff` changes (`scripts/checks/projects.mjs`). That run writes to the default results folder, `~/.cache/scip-tsrs-bench`. It has `selectBy: "inputs"`, so PR CI never runs it. A run takes about 15 minutes.

## The repositories

| Repository | Why |
| --- | --- |
| vscode `src/tsconfig.json` | The largest known TypeScript project. |
| next.js `packages/next/tsconfig.json` | A large TypeScript and TSX package. |
| typescript `src/tsconfig.json` | A solution config with project references (13 references, no files of its own). |
| tanstack-query (`--pnpm-workspaces`) | A pnpm monorepo, with Svelte, Solid, Vue and Angular packages. |
| webpack `tsconfig.json` | A JavaScript project with `allowJs` and `checkJs`: CommonJS `require`, `module.exports` and JSDoc types. |
| preact `jsconfig.json` | A `jsconfig.json` project with `baseUrl`, `paths` and `checkJs`. |

## Occurrences

Each row compares the occurrences by document, range and role (`scip_diff`). The share is of the occurrences of scip-typescript.

| Repository | Commit | Arguments | Documents (0.6.2 / scip-tsrs) | Role | Same | Different | Missing | Extra |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
| next.js | [`5b4dd059c`](https://github.com/vercel/next.js/tree/5b4dd059cf1bcb92c89f504398ae71b40d2269b7) | `packages/next/tsconfig.json` | 1,786 / 1,786 | all | 401,414 (99.76%) | 923 (0.23%) | 49 (0.01%) | 16 |
|  |  |  |  | definition | 87,711 (99.85%) | 132 (0.15%) | 0 (0.00%) | 1 |
|  |  |  |  | reference | 313,703 (99.73%) | 791 (0.25%) | 49 (0.02%) | 15 |
| preact | [`05d9e9bfb`](https://github.com/preactjs/preact/tree/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295) | `jsconfig.json` | 210 / 210 | all | 70,743 (97.83%) | 1,150 (1.59%) | 416 (0.58%) | 46 |
|  |  |  |  | definition | 14,398 (100.00%) | 0 (0.00%) | 0 (0.00%) | 36 |
|  |  |  |  | reference | 56,345 (97.30%) | 1,150 (1.99%) | 416 (0.72%) | 10 |
| tanstack-query | [`e7916a9e2`](https://github.com/TanStack/query/tree/e7916a9e2eb695531fe3aa7bc9983e3bc734889a) | `--pnpm-workspaces` | 2,120 / 2,070 | all | 302,501 (98.87%) | 1,041 (0.34%) | 2,420 (0.79%) | 15 |
|  |  |  |  | definition | 82,804 (99.21%) | 13 (0.02%) | 650 (0.78%) | 2 |
|  |  |  |  | reference | 219,697 (98.74%) | 1,028 (0.46%) | 1,770 (0.80%) | 13 |
| typescript | [`050880ce5`](https://github.com/microsoft/TypeScript/tree/050880ce59e30b356b686bd3144efe24f875ebc8) | `src/tsconfig.json` | 600 / 600 | all | 568,021 (100.00%) | 8 (0.00%) | 3 (0.00%) | 3 |
|  |  |  |  | definition | 102,172 (100.00%) | 0 (0.00%) | 0 (0.00%) | 0 |
|  |  |  |  | reference | 465,849 (100.00%) | 8 (0.00%) | 3 (0.00%) | 3 |
| vscode | [`5b559f54b`](https://github.com/microsoft/vscode/tree/5b559f54b08a9ba295c1411b1025dd05a6b38f9e) | `src/tsconfig.json` | 12,350 / 12,350 | all | 9,709,972 (99.70%) | 20,461 (0.21%) | 8,797 (0.09%) | 492 |
|  |  |  |  | definition | 1,846,843 (99.86%) | 2,576 (0.14%) | 2 (0.00%) | 2 |
|  |  |  |  | reference | 7,863,129 (99.66%) | 17,885 (0.23%) | 8,795 (0.11%) | 490 |
| webpack | [`5246a9e4e`](https://github.com/webpack/webpack/tree/5246a9e4e0ac4dfa8f063269fa9efbf61599b628) | `tsconfig.json` | 1,047 / 1,047 | all | 473,126 (77.05%) | 116,989 (19.05%) | 23,970 (3.90%) | 16,509 |
|  |  |  |  | definition | 99,118 (99.96%) | 38 (0.04%) | 0 (0.00%) | 52 |
|  |  |  |  | reference | 374,008 (72.63%) | 116,951 (22.71%) | 23,970 (4.66%) | 16,457 |

## scip lint

`scip lint` of the pinned scip (`scip-cli.txt`) on the index of each indexer. Each cell is the number of messages of that kind. "No target" is the number of relationship targets that no document and no external symbol of the index has.

| Repository | Indexer | global without information | local with a descriptor | local without a definition | relationship target in a later document | repeated relationship of a local | No target |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| next.js | scip-tsrs | 0 | 13 | 145 | 138 | 0 | 0 |
| next.js | scip-typescript | 68,224 | 13 | 145 | 291 | 0 | 30 |
| preact | scip-tsrs | 0 | 2 | 114 | 451 | 90 | 0 |
| preact | scip-typescript | 6,865 | 2 | 142 | 692 | 73 | 19 |
| tanstack-query | scip-tsrs | 0 | 1 | 6,649 | 40 | 14 | 0 |
| tanstack-query | scip-typescript | 52,344 | 1 | 6,738 | 125 | 0 | 3 |
| typescript | scip-tsrs | 0 | 11 | 48 | 10 | 0 | 0 |
| typescript | scip-typescript | 92,403 | 11 | 48 | 638 | 0 | 377 |
| vscode | scip-tsrs | 0 | 413 | 57 | 45,707 | 252 | 0 |
| vscode | scip-typescript | 1,028,885 | 413 | 71 | 26,532 | 209 | 118 |
| webpack | scip-tsrs | 0 | 0 | 2,269 | 919 | 2 | 0 |
| webpack | scip-typescript | 59,173 | 0 | 3,527 | 953 | 0 | 9 |

The known lint classes:

- **relationship target in a later document.** `scip lint` 0.10.0 reads the documents in a random order (a Go map) and checks the relationships of each document before it reads the next one. Thus the count changes from run to run. The harness checks each target against the symbol information of the whole index ("No target").
- **local without a definition.** A reference to a local symbol that has no definition in its document (classes 2, 3 and 5). Each index writes the `SymbolInformation` of a local at its definition. Known only when scip-tsrs has at most as many as scip-typescript.
- **local with a descriptor.** scip-typescript 0.6.2 writes `` local <N>`<constructor>`(). `` for the constructor of a class that is a local. scip-tsrs writes the same symbol (decision 3). The message does not name the symbol, so this kind is known only when scip-tsrs has at most as many as scip-typescript.
- **repeated relationship of a local.** `scip lint` keys the relationships by the symbol string in the whole index, but a local symbol belongs to its document. Two documents that each have a `local <N>` with a relationship to the same symbol give this warning. scip-tsrs writes more relationships of locals (decision 9), so it has more of these warnings. The lint counts a relationship only when it found its target, so this count also changes from run to run.

## Classes of differences

Each different, missing or extra occurrence has one class. The numbers are the classes of ADR-077, decision 3. An `open` class has no known cause.

| Class | next.js | preact | tanstack-query | typescript | vscode | webpack | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Library symbols | 13 | 43 | 28 | 0 | 2,856 | 0 | 2,940 |
| 2. References to locals of another file | 48 | 411 | 105 | 0 | 8,749 | 29,725 | 39,038 |
| 3. Counter shifts | 908 | 1,067 | 748 | 8 | 17,635 | 95,949 | 116,315 |
| 4. JavaScript semantics | 0 | 84 | 0 | 0 | 0 | 31,783 | 31,867 |
| 5. Checker answers | 19 | 7 | 6 | 6 | 510 | 11 | 559 |
| 7. Svelte | 0 | 0 | 2,589 | 0 | 0 | 0 | 2,589 |

### 1. Library symbols

The library of TypeScript 7 declares the name in another `lib.*.d.ts` file or in another interface than the library of TypeScript 6.

- another library declaration: 2,858
- a library declaration that only one library has: 82

- next.js, [`packages/next/src/client/app-link-gc.ts:13`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/client/app-link-gc.ts#L13) (reference): `if (link.dataset.precedence?.startsWith('next')) {`
  - 0.6.2: `` typescript 6.0.3 lib/`lib.dom.d.ts`/HTMLOrSVGElement#dataset. ``
  - scip-tsrs: `` typescript 6.0.3 lib/`lib.dom.d.ts`/HTMLOrSVGOrMathMLElement#dataset. ``
- preact, [`compat/test/browser/events.test.jsx:20`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/test/browser/events.test.jsx#L20) (reference): `proto = Element.prototype;`
  - 0.6.2: `` typescript 6.0.3 lib/`lib.dom.d.ts`/Element.typeLiteral98:prototype. ``
  - scip-tsrs: `` typescript 6.0.3 lib/`lib.dom.d.ts`/Element.typeLiteral94:prototype. ``
- tanstack-query, [`examples/lit/batching/src/services/characters/api.ts:19`](https://github.com/TanStack/query/blob/e7916a9e2eb695531fe3aa7bc9983e3bc734889a/examples/lit/batching/src/services/characters/api.ts#L19) (reference): `const characterMap = new Map<number, CharacterT>()`
  - 0.6.2: `` typescript 6.0.3 lib/`lib.esnext.collection.d.ts`/Map# ``
  - scip-tsrs: `` typescript 6.0.3 lib/`lib.es2026.collection.d.ts`/Map# ``

### 2. References to locals of another file

scip-typescript writes a reference to a local of another file, which has no definition in the document, for example for an expando assignment (`plugin.postcss = true`) or a CommonJS `exports`. TypeScript 7 does not add that declaration, or it gives the declaration in the document.

- a reference to a local of another file: 39,038

- next.js, [`packages/next/src/build/webpack/loaders/css-loader/src/plugins/index.ts:1`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/build/webpack/loaders/css-loader/src/plugins/index.ts#L1) (reference): `import importParser from './postcss-import-parser'`
  - 0.6.2: `local 3`
  - scip-tsrs: (none)
- preact, [`compat/client.js:18`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/client.js#L18) (reference): `exports.hydrateRoot = function (container, children) {`
  - 0.6.2: `local 8`
  - scip-tsrs: `` preact-compat HEAD `client.js`/ ``
- tanstack-query, [`packages/angular-query/scripts/inject-schematic-package-info.js:15`](https://github.com/TanStack/query/blob/e7916a9e2eb695531fe3aa7bc9983e3bc734889a/packages/angular-query/scripts/inject-schematic-package-info.js#L15) (reference): `['__ANGULAR_QUERY_PACKAGE_NAME__', queryPackage.name],`
  - 0.6.2: `local 7`
  - scip-tsrs: `` @tanstack/angular-query 5.108.4 scripts/`inject-schematic-package-info.js`/readPackageJson().typeLiteral3:name. ``

### 3. Counter shifts

The same declaration has another `typeLiteral<N>:`, `<name><N>:` or `local <N>` number. A local that only one index has (class 2 or 5) moves the counter of the file for all later declarations.

- another number of a local with no definition: 107,102
- another `typeLiteral<N>:` or `<name><N>:` number: 9,213

- next.js, [`packages/next/src/build/webpack-build/impl.ts:406`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/build/webpack-build/impl.ts#L406) (definition): `compilerName: keyof typeof COMPILER_INDEXES`
  - 0.6.2: `` next 16.5.0-canary.72 src/build/webpack-build/`impl.ts`/workerMain().(workerData)typeLiteral119:compilerName. ``
  - scip-tsrs: `` next 16.5.0-canary.72 src/build/webpack-build/`impl.ts`/workerMain().(workerData)typeLiteral121:compilerName. ``
- next.js, [`packages/next/src/build/webpack/config/blocks/css/index.ts:84`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/build/webpack/config/blocks/css/index.ts#L84) (reference): `creator.process = function (`
  - 0.6.2: `local 20`
  - scip-tsrs: `local 19`
- preact, [`compat/client.js:18`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/client.js#L18) (reference): `exports.hydrateRoot = function (container, children) {`
  - 0.6.2: `local 8`
  - scip-tsrs: `local 9`

### 4. JavaScript semantics

TypeScript 7 binds CommonJS `require`, `exports`, prototype members, and members with a JSDoc type in JavaScript files differently from TypeScript 6.

- a member access: 16,913
- a name that `require` binds: 12,818
- a CommonJS export assignment: 1,136
- the module string of `require`: 932
- a prototype member: 65
- a property of a destructuring: 2
- CommonJS `exports` or `module`: 1

- preact, [`compat/client.js:7`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/client.js#L7) (reference): `render(children, container);`
  - 0.6.2: `` preact-compat HEAD src/`index.d.ts`/React/render(). ``
  - scip-tsrs: `local@[0, 8, 14]`
- preact, [`compat/client.js:16`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/client.js#L16) (reference): `exports.createRoot = createRoot;`
  - 0.6.2: `` preact-compat HEAD `client.js`/createRoot(). ``
  - scip-tsrs: `` preact-compat HEAD `client.js`/ ``
- preact, [`compat/client.js:16`](https://github.com/preactjs/preact/blob/05d9e9bfbf89fd0e9d2121f7b8eb92982fcc1295/compat/client.js#L16) (reference): `exports.createRoot = createRoot;`
  - 0.6.2: `` preact-compat HEAD `client.js`/createRoot(). ``
  - scip-tsrs: `local 7`

### 5. Checker answers

TypeScript 7 selects another declaration than TypeScript 6 for the same name, or only one of them resolves the name.

- a declaration that the walk does not visit: 435
- a declaration that only TypeScript 6 resolves: 53
- another declaration of the same name: 52
- a declaration that only TypeScript 7 resolves: 19

- next.js, [`packages/next/src/build/webpack-build/impl.ts:354`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/build/webpack-build/impl.ts#L354) (reference): `const page_name = parsed && parsed.groups && parsed.groups.page_name`
  - 0.6.2: (none)
  - scip-tsrs: `local 108`
- next.js, [`packages/next/src/export/index.ts:915`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/export/index.ts#L915) (reference): `durations.durationsByPath.set(path, result.duration)`
  - 0.6.2: `` next 16.5.0-canary.72 src/export/`types.ts`/ExportAppResult#typeLiteral48:byPage.Map:typeLiteral414:durationsByPath. ``
  - scip-tsrs: `` next 16.5.0-canary.72 src/export/`index.ts`/durationsByPath0: ``
- next.js, [`packages/next/src/server/render.tsx:1447`](https://github.com/vercel/next.js/blob/5b4dd059cf1bcb92c89f504398ae71b40d2269b7/packages/next/src/server/render.tsx#L1447) (reference): `const { docProps } = documentInitialPropsRes || {}`
  - 0.6.2: (none)
  - scip-tsrs: `` next 16.5.0-canary.72 src/server/`render.tsx`/docProps0: ``

### 7. Svelte

scip-tsrs does not index `.svelte` files (decision 6).

- a `.svelte` document: 2,259
- a reference to a Svelte component or to the `svelte` package: 330

- tanstack-query, [`packages/svelte-query-devtools/src/SvelteQueryDevtools.svelte:1`](https://github.com/TanStack/query/blob/e7916a9e2eb695531fe3aa7bc9983e3bc734889a/packages/svelte-query-devtools/src/SvelteQueryDevtools.svelte#L1) (definition): `<script lang="ts">`
  - 0.6.2: `` @tanstack/svelte-query-devtools 6.4.7 src/`SvelteQueryDevtools.svelte`/ ``
  - scip-tsrs: (none)
- tanstack-query, [`packages/svelte-query-devtools/src/index.ts:2`](https://github.com/TanStack/query/blob/e7916a9e2eb695531fe3aa7bc9983e3bc734889a/packages/svelte-query-devtools/src/index.ts#L2) (reference): `import Devtools from './SvelteQueryDevtools.svelte'`
  - 0.6.2: `` @tanstack/svelte-query-devtools 6.4.7 src/`SvelteQueryDevtools.svelte`/ ``
  - scip-tsrs: `local 1`

## The order of the documents

scip-tsrs writes the documents of a project in the order of scip-typescript 0.6.2. 0.6.2 writes the source files of the config in the order of `program.getSourceFiles()` (`ProjectIndexer.ts`), not in the order of the root files: a file comes after the files that it imports. scip-tsrs takes the files of `Program::source_files()` of tsrs in the same way. tsrs sorts the entries of each folder (`read_dir` of `tsrs_vfs`), so the order does not depend on the file system. The test `documents_have_the_order_of_scip_typescript` (`tests/snapshots.rs`) compares the order of the `syntax` fixture with the order of the 0.6.2 index. In that order, `property-assignment.ts` comes before `property-assignment-reference.ts`, which imports it. No fix of the order was necessary: the test passed before this change too, and it is a guard. A sort by file name (the order of the root files) makes it fail.

The `NO_EARLIER_RELATIONSHIP_TARGET` messages of `scip lint` do not come from the order of the documents. `lintMainPure` of scip 0.10.0 reads the documents from a Go map, so the order changes at each run, and it checks the relationships of each document before it reads the next document. Five runs of `scip lint` on the same index of the `syntax` fixture gave 0, 5, 0, 5 and 3 such messages. The snapshot tests now check each relationship target against the symbol information of the whole index (`check_relationship_targets`), and the harness does the same ("No target").

## The rules of the classes

`bench/parity.py` gives each difference a class with rules. Each rule needs evidence in the symbols, the language of the document or the source text. `bench/parity_test.py` tests the rules. The rules are in this order:

1. A `.svelte` document, or a symbol of a `.svelte` file or of the `svelte` package: class 7.
2. Two library symbols: class 1.
3. Two locals with no definition in the document, or two symbols that are equal without the numbers of `typeLiteral<N>:` and `<name><N>:`: class 3.
4. A reference of 0.6.2 to a local with no definition in the document: class 2.
5. A definition that only one index has: an open class, except a prototype member of a JavaScript document (class 4).
6. A reference in a JavaScript document (`.js`, `.cjs`, `.mjs`, `.jsx`): class 4 when the source text shows a cause of decision 3:
   - the module string of `require(…)`;
   - `exports` or `module`, or the name of `module.exports.name = value`;
   - a name that `const … = require("m")` binds in the document, where each symbol is for that name, is the file of `m`, is a declaration in the file of `m`, or (for 0.6.2) any symbol when scip-tsrs gives the local of the destructuring;
   - for the other causes, each symbol must be for the name at the range: a prototype member (the name of `X.prototype.name`, or the name argument of `Object.defineProperty(X.prototype, …)`), a member access (`x.name`), or a property of a destructuring.

   Other differences of a JavaScript document go to the next rules.
7. A library symbol that only one index has, in a TypeScript document: class 1.
8. A reference of scip-tsrs to a local with no definition in the document, where 0.6.2 has no symbol: class 5 (for example a named group of a regular expression, `match.groups.name`, which TypeScript 7 resolves to a declaration that the walk does not visit).
9. Two symbols with the same name (the last descriptor, the class of a constructor, the property of an accessor, or the source text at the definition of a local), or a reference of one index whose name is the source text at the range: class 5.
10. Else: an open class.

These are the limits of the rules:

- The rules of class 4 show the place and the name of a JavaScript binding, not the answer of the checker. The samples of webpack and preact show the causes of decision 3: `require` destructuring binds to the local in TypeScript 7 (`const { NodeType } = require("./data")`), TypeScript 7 resolves inherited `this` properties through `class X extends Base` with a `require` of `Base`, and members with a JSDoc type resolve to other declarations.
- Rules 3 and 9 compare names, not declarations. A bug that selects another declaration of the same name is in class 3 or 5.
- The baseline is the guard for these limits: a bug that changes the differences changes the digest of their class, also when the class is known.
- The harness finds no class 6 (compiler options) in these repositories. scip-tsrs writes no warning of a removed option for any of them.
