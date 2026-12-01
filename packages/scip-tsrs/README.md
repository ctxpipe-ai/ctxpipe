# scip-tsrs

scip-tsrs is a [SCIP](https://github.com/scip-code/scip) indexer for TypeScript and JavaScript. We wrote it in Rust on the compiler crates of [tsrs](https://github.com/oxc-project/tsrs), a Rust port of the TypeScript 7 compiler. It writes the symbol strings of [scip-typescript](https://github.com/sourcegraph/scip-typescript) 0.6.2, so a consumer of scip-typescript indexes can read its indexes.

The checker runs in the same process as the indexer, and the binary embeds the `lib.*.d.ts` files. Thus the indexer needs no Node and no `typescript` package. On the largest project of the benchmarks (vscode `src`), it uses about a quarter of the memory and a sixth of the wall time of scip-typescript.

The design is [ADR-077](../../.ai/memory/decisions/ADR-077-scip-tsrs-typescript-indexer-in-rust.md).

## Status

- `scip-tsrs` is an internal name. The package is not published: there is no crate on crates.io, no npm package and no release of its own. The name `scip-tsrs` on crates.io belongs to another project (see "Prior art"). A publication would give this package a new name first.
- The code search of ctxpipe uses the indexer. It gets a Linux binary that CI builds from a commit on `main`.
- The tsrs crates are beta versions (`=7.1.0-beta.tsrs5`).

## Build from source

You need git and [rustup](https://rustup.rs/). `rust-toolchain.toml` pins the Rust version that the tsrs crates need (1.100.0).

```sh
git clone https://github.com/ctxpipe-ai/ctxpipe.git
cd ctxpipe/packages/scip-tsrs
rustup toolchain install
cargo build --release --locked
```

The binary is `target/release/scip-tsrs`.

## Usage

```sh
scip-tsrs index [projects...] [flags]
```

Run the command in the root of the repository. A project is a directory or the path of a `tsconfig.json` or `jsconfig.json`, relative to the working directory. With no project and no workspace flag, the indexer indexes the working directory. The document paths in the index are relative to the working directory.

| Flag | Default | Effect |
| --- | --- | --- |
| `--output <file>` | `index.scip` | The path of the index. The indexer writes a temporary file in the same folder and then renames it, so a run that stops never leaves a partial index. |
| `--infer-tsconfig` | off | When a project directory has no `tsconfig.json`, index it with an inferred config, as scip-typescript does. |
| `--yarn-workspaces` | off | Also index each workspace that `yarn workspaces` lists. |
| `--pnpm-workspaces` | off | Also index each workspace that `pnpm ls` lists. |
| `--npm-workspaces` | off | Also index each workspace of the `workspaces` field of `package.json`. |
| `--progress-bar` | off | Show a progress bar on stderr when stderr is a terminal. Without it, the indexer writes a `.` to stdout at most once a second. |
| `--max-file-byte-size <size>` | `1mb` | Skip a file that is larger. The size is a number with an optional `kb`, `mb` or `gb` (factors of 1,000). `0` skips no file. |

- When you give more than one workspace flag, Yarn has priority over pnpm, and pnpm has priority over npm, as in scip-typescript.
- A `--flag value` and a `--flag=value` are the same.
- A project that fails does not stop the other projects. The exit code is 0 when the run wrote at least one document. It is 1 when no file was indexed, or when the arguments or the output are not valid.

The flags are a subset of `scip-typescript index`, with the same defaults. The indexer does not have the other flags of scip-typescript. We add a flag only when a caller needs it.

## Differences from scip-typescript 0.6.2

The output is not identical to scip-typescript 0.6.2, because scip-typescript runs the TypeScript 6 compiler and tsrs ports TypeScript 7. Each difference has one of these classes (ADR-077, decision 3):

1. **Library symbols.** The standard library is the one of TypeScript 7. A library symbol has the TypeScript version that tsrs pins, and some declarations are in other `lib.*.d.ts` files.
2. **References to locals of another file.** scip-typescript writes a reference to a local of another file when TypeScript 6 adds an expando assignment as a declaration. That reference has no target. scip-tsrs does not write it.
3. **Counter shifts.** Difference 2 moves the per-file counters of scip-typescript. The same declaration can then have another `local <N>`, `typeLiteral<N>:` or `name<N>:` number.
4. **JavaScript semantics.** TypeScript 7 binds CommonJS `require` destructuring, global assignments and JSDoc in JavaScript files differently. A JavaScript project has more differences than a TypeScript project.
5. **Checker answers.** TypeScript 7 can select another declaration, or print a type in another form. This changes a symbol in a small number of cases, and the hover text in more cases.
6. **Compiler options.** TypeScript 7 removes some options of TypeScript 6. When a removed option makes a project fail to load, the indexer removes that option, writes a warning and continues.
7. **Svelte.** The indexer does not index `.svelte` files.
8. **Additions.** scip-tsrs adds information that scip-typescript 0.6.2 does not write: display names and kinds of all symbols, `external_symbols`, inherited documentation, and the relationships of inherited members. The additions change no symbol, range or role.

[`PARITY.md`](PARITY.md) compares the two indexers on six public repositories and gives the number and examples of each class. On the TypeScript repositories, 98.87% (tanstack-query, with Svelte) to 100.00% (TypeScript) of the occurrences of scip-typescript have the same symbol. On the JavaScript repositories, it is 97.83% (preact) and 77.05% (webpack).

## Limits

- **No Svelte and no Vue.** Both need a JavaScript transform, thus Node. Index a project that contains such files with scip-typescript.
- **Memory.** The indexer loads one tsconfig project at a time, writes its documents, and frees the program before the next project. Thus the peak memory is the peak of the largest project, not the sum of all projects. One checker answers all the queries of the walk, so the output does not depend on the number of threads. The information of external symbols stays in memory until the last project ends.
- **No dependencies installed.** As with scip-typescript, a package that is not installed gives no symbols of that package.

## Benchmarks

The values are from [`BENCHMARKS.md`](BENCHMARKS.md), which gives the method, the machine and all runs. Each run is one indexer in a Linux container with a memory limit (2, 4, 8 and 32 GB), with the command line of the code search of ctxpipe. scip-typescript gets the Node heap of that code search. The ranges include the two runs at each limit that pass. For scip-typescript on vscode, `/` separates the two runs at 32 GB, because no smaller limit passes.

| Repository | Indexer | Smallest limit that passes | Peak RSS (MB) | Wall time (s) |
| --- | --- | --- | ---: | ---: |
| vscode `src` | scip-tsrs | 4 GB | 3,571 to 3,585 | 41.7 to 47.2 |
| | scip-typescript | none with the heap of the code search; 32 GB with a 16,000 MB heap | 12,587 / 13,538 | 278.6 / 284.1 |
| next.js `packages/next` | scip-tsrs | 2 GB | 196 | 1.7 to 1.9 |
| | scip-typescript | 4 GB | 900 to 965 | 11.2 to 12.3 |
| typescript `src` | scip-tsrs | 2 GB | 198 to 210 | 2.5 to 2.9 |
| | scip-typescript | 2 GB | 837 to 1,532 | 15.0 to 20.7 |
| tanstack-query (`--pnpm-workspaces`) | scip-tsrs | 2 GB | 106 to 122 | 4.7 to 8.8 |
| | scip-typescript | 2 GB | 685 to 1,191 | 19.3 to 29.6 |

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License and prior art

The license of this package is the Apache License, Version 2.0 ([`LICENSE`](LICENSE)). The rest of the ctxpipe repository is MIT.

[`NOTICE`](NOTICE) names the projects that this package uses code or fixtures from:

- [scip-typescript](https://github.com/sourcegraph/scip-typescript) (Apache-2.0): the indexer ports its symbol logic, and the snapshot tests port its fixtures and its expected outputs of version 0.6.2.
- [tsrs](https://github.com/oxc-project/tsrs) (Apache-2.0): the indexer links its compiler crates.
- [daikonic-org/scip-tsrs](https://github.com/daikonic-org/scip-tsrs) (Apache-2.0): an earlier indexer on the same crates, with the same name. This package takes some of its features and copies some of its code, with a comment at each copied part. Its symbol strings differ from scip-typescript on purpose; this package keeps the symbol strings of scip-typescript.
