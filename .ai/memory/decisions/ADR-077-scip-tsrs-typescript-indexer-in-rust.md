# ADR-077: scip-tsrs, a SCIP indexer for TypeScript and JavaScript in Rust on the tsrs compiler crates

**Status:** Accepted | **Date:** 2026-11-30 (amended 2026-11-30: the CTO's decision on the name and the publication; features from the prior art) | **Tags:** codesearch, scip, typescript, rust, tsrs, packaging, release

Ticket: [CTX-1829](https://linear.app/ctxpipe/issue/CTX-1829). Epic: [CTX-1828](https://linear.app/ctxpipe/issue/CTX-1828). Evidence: the spike [CTX-1827](https://linear.app/ctxpipe/issue/CTX-1827).

The spike recommends that the work continues. The CTO selected our own rewrite with the internal name `scip-tsrs` and no publication for now (see "The CTO's decision").

## Context

codesearch makes the TypeScript code graph with `scip-typescript` 0.6.2 ([ADR-008](ADR-008-codesearch-zoekt-orchestration.md)). scip-typescript runs the TypeScript 6 compiler in Node. The type checker uses most of the memory, and the SCIP layer of scip-typescript is thin.

Large projects stop at the Node heap limit. In the gortex experiment ([CTX-1763](https://linear.app/ctxpipe/issue/CTX-1763)), vscode `src` and `extensions/copilot` failed this way. In production, each SCIP run gets 2,304 MB of heap in a container of about 6 GB. A fix of the heap division (`nodeIndexerHeapMb`, separate work) gives a SCIP run about twice that heap.

**The spike.** The spike ([CTX-1827](https://linear.app/ctxpipe/issue/CTX-1827)) is a Rust indexer on the tsrs crates `=7.1.0-beta.tsrs6`. It follows `FileIndexer.ts` of scip-typescript 0.6.2 and writes the same symbol strings. It writes no documentation and no relationships. It does not index JavaScript prototype assignments or project references. Both tools ran on the host, with one run each, a warm file cache, and no dependencies installed:

| Project | Indexer | Result | Wall time | Peak RSS | Occurrences | Index size |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| vscode `src` | scip-typescript, 2,126 MB heap | out of memory after 25 s | — | 2,468 MB | — | — |
| vscode `src` | scip-typescript, 16,000 MB heap | indexed | 213.0 s | 13,498 MB | 9,739,230 | 1,113.6 MB |
| vscode `src` | spike | indexed | 34.5 s | 3,352 MB | 9,730,925 | 1,008.6 MB |
| next.js `packages/next` | scip-typescript, 16,000 MB heap | indexed | 12.4 s | 987 MB | 402,386 | 43.7 MB |
| next.js `packages/next` | spike | indexed | 3.9 s | 191 MB | 402,353 | 39.2 MB |
| zulip (root `tsconfig.json`) | scip-typescript, 16,000 MB heap | indexed | 15.5 s | 801 MB | 293,418 | 24.9 MB |
| zulip (root `tsconfig.json`) | spike | indexed | 1.5 s | 141 MB | 291,038 | 22.0 MB |

The spike compared the occurrences by document, range and role. It named a local symbol by the range of its definition, because the local numbers depend on the visit order:

| Project | Same symbol | Different symbol | Not in the spike | Extra in the spike |
| --- | ---: | ---: | ---: | ---: |
| vscode | 99.70% | 0.21% | 0.09% | 492 |
| next.js | 99.76% | 0.23% | 0.01% | 16 |
| zulip | 95.89% | 3.17% | 0.94% | 387 |

These are the causes of the differences:

- **References to locals of another file.** TypeScript 6 adds an expando assignment (for example `$.SVG = …`) as one more declaration of the symbol. scip-typescript then writes a reference to a local of another file, which has no target. TypeScript 7 does not do this.
- **Counter shifts.** Each such extra local moves the per-file counters of scip-typescript. All later `local <N>`, `typeLiteral<N>:` and `name<N>:` symbols of that file then have other numbers for the same declarations.
- **JavaScript semantics.** TypeScript 7 binds CommonJS `require` destructuring, global assignments and JSDoc in JavaScript files differently. 70% of the zulip differences are in `.cjs` test files.
- **Library files.** Some declarations moved to other `lib.*.d.ts` files in TypeScript 7 (for example `lib.es2026.collection.d.ts`).

The crates did not block the work. All the checker calls that scip-typescript uses are public in tsrs6. These are the gaps:

- `Checker::resolve_name` is `pub(crate)`. Only the JavaScript prototype case (`Object.defineProperty`) needs it.
- `tsrs_ast::is_object_literal_element` does not include the JSX attributes. The spike has its own copy.
- The tsrs6 crates need Rust 1.100.

The spike did not profile the 3.35 GB on vscode. It keeps one `String` for each declaration node in its symbol cache.

tsrs ([oxc-project/tsrs](https://github.com/oxc-project/tsrs), Apache-2.0) is a function-by-function Rust port of the TypeScript 7 compiler (typescript-go). Its maintainers state about 70% less memory than TypeScript 7. tsrs publishes its compiler as crates on crates.io at one shared version (now `7.1.0-beta.tsrs6`). The crates follow the internal structure of typescript-go. They are not a designed library API: many checker functions are `pub(crate)`, and some have a public `_exported` wrapper. A Rust indexer can call the checker in the same process. Thus it does not cross a process boundary for each query.

These are the facts about the crates that this design uses:

- `tsrs_compiler::new_program` gives a `&'static Program`. The program stays in memory until a call to `tsrs_compiler::free_unshared_program` (unsafe) frees it.
- `tsrs_vfs::bundled` embeds the `lib.*.d.ts` files. Thus a binary needs no Node and no `typescript` package.
- The default checker settings of tsrs follow the pinned TypeScript. With more than one checker, the result can depend on how the files are assigned to the checkers.
- Content mappers (`.vue`, `.svelte`, `.astro`) run external JavaScript (`runExternalCode`).

**Prior art.** [daikonic-org/scip-tsrs](https://github.com/daikonic-org/scip-tsrs) (Apache-2.0) is an alpha indexer on the same crates. It has one maintainer, and its first release was on 2026-11-11. It owns the crates.io name `scip-tsrs` (0.2.2, tsrs crates `=0.24.0`). It follows the conventions of scip-typescript but does not aim for the same symbol strings: it adds local symbol names and uses `key<N>:` object members. It compares its output with scip-typescript 0.4.0. It has no npm package, and it has no workspace flags. It has few commits and few iterations. Our own rewrite gives us control of the fixes (see "The CTO's decision").

## Decision

### 1. One package, `packages/scip-tsrs`, in the public repository

The indexer is the Rust crate in `packages/scip-tsrs/`. Its internal name is `scip-tsrs`. The crate has `publish = false`. Before a publication, the package gets a new name, because the prior art owns `scip-tsrs` on crates.io (decision 8).

- **License.** The package is Apache-2.0, with a `LICENSE` and a `NOTICE` file in the package directory. The rest of the repository stays MIT. The package ports logic and snapshot fixtures from scip-typescript (Apache-2.0) and links the tsrs crates (Apache-2.0). The `NOTICE` file names both projects. Each ported fixture keeps its attribution.
- **Cargo.** The crate has its own `Cargo.toml`, `Cargo.lock` and `rust-toolchain.toml` in the package directory, as the converter has ([`apps/backend/converter`](../../../apps/backend/converter/Cargo.toml)). There is no root Cargo workspace. The toolchain pin is a Rust version that the pinned tsrs crates accept (now 1.100), because the tsrs crates set that `rust-version`.
- **Modules.** One module, `tsrs.rs`, holds all calls to the tsrs crates and all `unsafe` code. The other modules use only this module's types. Thus a change of the crate API changes one module.
- **npm launcher (at publication).** The npm files are in `packages/scip-tsrs/npm/`: the launcher script and the templates of the `package.json` files. `packages/scip-tsrs/` has no `package.json`, so the package is not a pnpm workspace package. Thus Changesets, `pnpm release` and the canary snapshots of `deploy.yaml` do not see it, and the release workflow of decision 8 is its only publisher. The `cargo` check (decision 2) tests the launcher script.
- **Agents.** `packages/scip-tsrs/AGENTS.md` gives the commands (build, test, update of the snapshots, parity harness) and the rules of the package. The root `AGENTS.md` links it, as it links the other packages. The agent harness check then checks its size, as for each `AGENTS.md`.

### 2. The checks

- **The Rust checks.** A new check family `cargo` has one check for each Cargo package under `packages/`, for example `cargo:test:packages/scip-tsrs/Cargo.toml`. The check runs `cargo fmt --check`, `cargo clippy --locked -- -D warnings` and `cargo test --locked`. The test step includes the snapshot tests and the SCIP validity check (decision 7). The inputs of the check are the package directory. The check runs in CI on a GitHub-hosted runner ([ADR-065](ADR-065-light-ci-jobs-on-github-hosted-runners.md)) and through `factory check`. The `cargo` prerequisite installs nothing. It fails with the `rustup` command when the toolchain is missing.
- **The environment of cargo.** Build scripts and procedural macros run in this check. Thus cargo gets only `PATH`, `HOME`, `CARGO_HOME` and `RUSTUP_HOME`, as in the converter prerequisite. The CI job has `contents: read` and no secret.
- **The age of crates.** A pull request that changes a `Cargo.lock` runs a policy check. The check fails when a crate version that the pull request adds was published on crates.io less than 7 days before. This is the rule of `minimumReleaseAge` in `pnpm-workspace.yaml`. The check also fails on a `Cargo.lock` entry whose source is not crates.io (a git source or another registry), because such an entry has no publish date. A path dependency inside the package directory is permitted. The check also lists each new crate that has a build script or is a procedural macro, so that the review sees the new code that runs at build time.
- **Other tools.** `pnpm format` (Oxfmt) does not read Rust. `cargo fmt` formats the Rust code, in the same check.

### 3. The symbol strings of scip-typescript 0.6.2

The indexer writes the symbol strings that scip-typescript 0.6.2 writes. Thus the current SCIP consumers and cross-repository links continue to work.

- **Scheme.** The scheme of each global symbol stays `scip-typescript`: `scip-typescript npm <package> <version> <descriptors>`. The ctxpipe backend maps a scheme to a language ([`languages.ts`](../../../apps/backend/src/mcp/framework/languages.ts)), and other consumers (for example Sourcegraph) do the same. `Metadata.tool_info.name` is `scip-tsrs`, so that a reader can see which tool wrote the index.
- **Package.** The package name and version come from the nearest `package.json` that has a `name`, with the rules of `Packages.ts`. The version is `HEAD` when the `package.json` has no version. The package is `. .` when no `package.json` names a package. A file outside the project root with no named `package.json` above it keeps only its file name.
- **Descriptors.** The descriptors are those of `FileIndexer.descriptor()`: `<file>/` namespaces, `#` types, `.` terms, `().` methods, `<constructor>`, `<get>` and `<set>` accessors, `(param)`, `[T]`, and the counter-based `name<N>:` and `typeLiteral<N>:` meta descriptors. Backtick escapes are applied when a name is not a simple identifier.
- **Locals.** Local symbols are `local <N>`, with one counter for each file.
- **Walk order.** The walk visits the AST in the order of scip-typescript. The counters (locals, property assignments, type literals) then give the same numbers.
- **Occurrences and roles.** Occurrences, roles, `enclosing_range`, `SymbolInformation` (kind, display name, documentation, enclosing symbol) and relationships (implementation, reference, type definition) follow `FileIndexer.ts`. That includes alias resolution, JSX attributes, shorthand properties, object binding patterns and prototype assignments.
- **Positions.** Positions are UTF-16 code units from the line start, as in scip-typescript.

These are the known differences. The parity report (decision 7) measures each one, and the README lists them:

1. **Library symbols.** The standard library is the `lib.*.d.ts` of TypeScript 7, which tsrs embeds. A library symbol has the TypeScript version that tsrs pins (for example `typescript 7.1.0-beta`), not `typescript 6.0.3`, because the declaration comes from that version. Some declarations are also in other library files than in TypeScript 6. The indexer has no option that writes the TypeScript 6 name.
2. **References to locals of another file.** scip-typescript writes a reference to a local of another file when TypeScript 6 adds an expando assignment as a declaration. Such a reference has no target. TypeScript 7 does not add that declaration, so the indexer does not write the reference.
3. **Counter shifts.** Difference 2 moves the per-file counters of scip-typescript. The same declaration can then have another `local <N>`, `typeLiteral<N>:` or `name<N>:` number.
4. **JavaScript semantics.** TypeScript 7 binds CommonJS `require` destructuring, global assignments and JSDoc in JavaScript files differently from TypeScript 6. A JavaScript project has more differences than a TypeScript project.
5. **Checker answers.** TypeScript 7 can select another declaration, or print a type in another form, than TypeScript 6. This changes a symbol in a small number of cases and the hover text (`documentation`) in more cases.
6. **Compiler options.** TypeScript 7 removes some options that TypeScript 6 accepted. When a removed option makes the project fail to load, the indexer removes that option and writes a warning. It does not stop the project.
7. **Svelte.** The indexer does not index `.svelte` files (decision 6).

The parity harness names a local by the range of its definition, and it compares a library symbol without its version. Thus differences 1 and 3 do not hide other differences. The parity report keeps a difference that has no known cause open. A release must not have an open difference of this type.

### 4. The tsrs dependency

- **Pins.** Each tsrs crate has an exact pin (`=7.1.0-beta.tsrs6`), and all tsrs crates have the same version. `Cargo.lock` is committed.
- **Upgrade.** An upgrade is one pull request that changes all the pins together. That pull request runs the snapshot tests and the parity harness. A change of a snapshot is part of the review. When the crate API changes, the same pull request changes `tsrs.rs`.
- **APIs that are not public.** When the indexer needs a function that is `pub(crate)`, the first choice is the public `_exported` wrapper or the `tsrs_ls` function that does the same work. If neither exists, the package copies the smallest logic it needs into `tsrs.rs`, with a comment that names the upstream function. Each such gap goes to the tsrs maintainers as an issue (an outward-facing step, so the CTO approves it first).
- **Age.** A tsrs upgrade follows the age rule of all crates (decision 2): the tsrs release must be on crates.io for at least 7 days.

### 5. The run model and the memory

- **One program at a time.** Each tsconfig project gets one `Program` in the process. The indexer writes the documents of the project to the output, and then frees the program (`free_unshared_program`) before the next project starts. The peak memory is then the peak of the largest project, not the sum of all projects.
- **Memory target.** The spike used 3.35 GB on vscode `src`. The indexer core ([CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830)) profiles that peak and makes it smaller (for example with interned symbol strings), so that the largest known project fits in the memory share of one codesearch SCIP run.
- **One checker for the walk.** One checker answers the queries of the walk. Thus the output does not depend on the checker count or on the file assignment. Parsing and binding can use the worker threads of tsrs. More checkers for the walk come only with a measurement that shows the same output.
- **Output by document.** The indexer writes each document to the output when it completes, as scip-typescript does. It does not keep the index in memory.
- **Project failures.** A project that fails does not stop the other projects. The exit code is 0 when at least one document was written. It is 1 when no file was indexed, or when the arguments or the output are not valid.
- **Messages.** The messages of scip-typescript that codesearch reads stay the same: `no files got indexed`, `no indexable files in project`, and the `error TS<code>` form of config diagnostics.

### 6. The scope

- **In scope.** TypeScript and JavaScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), `tsconfig.json` and `jsconfig.json`, project references, `--infer-tsconfig`, and the workspace flags.
- **Out of scope at first: Svelte and Vue.** scip-typescript transforms Svelte with svelte2tsx, a JavaScript library. tsrs transforms mapped files only through external JavaScript. Either way, the indexer needs Node again, and the reason for a standalone binary is gone. A later version can add Svelte and Vue as an optional mode that uses Node only when the project has such files.
- **codesearch and Svelte.** Until then, codesearch keeps scip-typescript for a project that contains `.svelte` files ([CTX-1835](https://linear.app/ctxpipe/issue/CTX-1835)).

### 7. The command line and the tests

- **Command line.** `scip-tsrs index [projects...]` accepts the flags of `scip-typescript index`, with the same defaults: `--cwd`, `--output` (default `index.scip`), `--infer-tsconfig`, `--yarn-workspaces`, `--yarn-berry-workspaces`, `--pnpm-workspaces`, `--npm-workspaces`, `--progress-bar` and `--no-progress-bar`, `--no-global-caches`, and `--max-file-byte-size`.
  - The command accepts all these flags because it is a drop-in replacement: a valid `scip-typescript index` command line must not fail with an unknown flag.
  - `--max-file-byte-size` changes the output: scip-typescript skips a file larger than 1 MB by default. The same default keeps the same documents.
  - `--no-global-caches` and `--yarn-berry-workspaces` have no effect of their own. Each program is freed before the next one starts, so there is no cache between projects, and `--yarn-berry-workspaces` is an alias of `--yarn-workspaces`, as in scip-typescript. The help text says so. The command lists the workspaces with the same package-manager commands as scip-typescript (`pnpm ls`, `yarn workspaces`, and the `workspaces` field for npm).
- **Snapshot tests.** The tests port the snapshot inputs of scip-typescript 0.6.2 and the expected outputs of 0.6.2. The format is the format of scip-typescript: each source line, followed by its occurrences. The test compares the scip-tsrs output with the 0.6.2 output. The test fails on a difference that is not in a committed list of known differences, and each entry in that list names its class from decision 3.
- **Parity harness.** The harness runs scip-tsrs and scip-typescript 0.6.2 on public repositories at fixed commits. It compares the occurrences by file, range, role and symbol, and it writes `PARITY.md` with the classes of differences. The harness runs on the host through `factory`, not in PR CI, because it needs large checkouts and Node.
- **Validity.** Each test output passes `scip lint` of the pinned `scip` command-line tool.
- **Benchmarks.** `BENCHMARKS.md` gives the method and the results (peak RSS, wall time, CPU time, index size, counts, and the result at fixed memory limits) for large public repositories ([CTX-1833](https://linear.app/ctxpipe/issue/CTX-1833)).

### 8. The distribution and the versions

**Not now.** The CTO deferred the publication (2026-11-30). Until a later decision:

- The package is not published: no npm package, no crates.io crate, no GitHub release, no release workflow, and no environment `package-release`. The crate keeps `publish = false` and the version `0.0.0`.
- codesearch builds the binary from the source of the same commit, in a cargo stage of its image, as the backend image builds the converter (`apps/backend/Dockerfile`). The stage builds with `--locked` and the pinned toolchain, and it copies only the binary into the image.
- At publication, the package gets a new name (the prior art owns `scip-tsrs` on crates.io), and the rest of this decision applies. Then codesearch installs a released, pinned version.

**At publication:**


- **Version numbers.** The version follows the pinned tsrs version. It is `<major>.<minor>.<n>`:
  - `<major>.<minor>` is the TypeScript version that the pinned tsrs release targets. For example, tsrs `7.1.0-beta.tsrs6` targets TypeScript 7.1, so the versions are `7.1.0`, `7.1.1`, and so on.
  - `<n>` counts the releases of scip-tsrs on that TypeScript version. A new tsrs revision on the same TypeScript version (for example `tsrs7`) is a new `<n>`.
  - A tsrs release that targets a new TypeScript version starts a new line (for example `7.2.0`).
  - The version is not a SemVer prerelease. Thus `cargo install` and npm `latest` select it, and `tsrsN` (which sorts as text) is not part of the order.
  - `scip-tsrs --version`, the release notes and the npm package metadata give the full tsrs version, for example `scip-tsrs 7.1.3 (tsrs 7.1.0-beta.tsrs6)`.
  - As with the `@types` packages, the version does not show a breaking change. The command line and the symbol strings follow scip-typescript (decisions 3 and 7), so they do not change in a breaking way on their own.
- **Version source.** The version is in `packages/scip-tsrs/Cargo.toml`. A release pull request changes it, together with `CHANGELOG.md` of the package. The pull request carries an empty changeset, because the package is not a workspace package.
- **One publisher.** Only the release workflow `scip-tsrs-release.yaml` publishes the package. It starts on a push to `main` that changes the version in `Cargo.toml`. A person can also start it from `main` to retry a release.
- **The build jobs.** One build job for each target: linux-x64, linux-arm64, darwin-x64 and darwin-arm64.
  - Each job builds and tests the binary with `--locked`, and makes the archive, its SHA-256 checksum and the npm tarball of the platform package.
  - The build jobs have `contents: read`, no `id-token` and no secret, because build scripts and procedural macros run in them.
  - One build job also makes the launcher tarball. The launcher names each platform package in `optionalDependencies` at the exact version of the release. This is a deliberate exception to the rule "write a range in package.json" of `AGENTS.md`: the launcher must run the binary of its own release.
- **The publish job.** One publish job takes the artifacts of the build jobs and verifies each checksum. It runs no cargo build, no install and no package script (`npm publish --ignore-scripts` of the tarballs, and `cargo publish --no-verify`, which compiles nothing). It runs in the GitHub environment `package-release`:
  - The environment permits deployments only from `main`, and it holds no secret.
  - Only this job has `id-token: write` and `contents: write`.
  - The stated need for this new environment is that the npm and crates.io trusted publishers name exactly this workflow file and this environment.
  - The job checks out only the commit of the run, which must be on `main`. It reads no cache that a build job writes.
  - `scripts/ci/check-secret-jobs.mjs` treats an OIDC job as a job that holds a secret. The job `scip-tsrs-release.yaml:publish` joins its list of OIDC publish jobs (`oidcPublishJob`), so that the guard still applies its pin rule and its cache rule to the job. The job also joins `artifactJobs`, because it downloads the artifacts of the build jobs. It runs no downloaded file: it publishes the tarballs with `--ignore-scripts`, and it uploads the archives as release assets.
  - The checksum check of the publish job is a transfer check only. The build jobs make the checksums, so the check does not prove that a build job made the right files. The protection is that the build jobs run only the reviewed code of `main` with `--locked`.
- **The order and the retry.** In this order, the publish job:
  1. makes a draft GitHub release with the archives and the checksums,
  2. publishes each platform package to npm,
  3. publishes the launcher to npm,
  4. publishes the crate to crates.io,
  5. publishes the GitHub release, which makes the tag `scip-tsrs-v<version>`.

  Each step first checks if its work is already done (the asset, the npm version, the crates.io version), and then skips it. The tag comes last, so it means that the release is complete. After a failure, a new run of the same version completes the missing steps.
- **Credentials.** npm and crates.io publish through trusted publishing (OIDC), so the repository stores no long-lived token. A new package or crate needs one first publication with a token before trusted publishing can be set up ([CTX-1834](https://linear.app/ctxpipe/issue/CTX-1834) confirms the current rules of each registry). The CTO makes each such token:
  - The token has only the scope to publish the new name, and a short expiry.
  - The CTO uses it once by hand, outside the repository, and puts it into no workflow secret.
  - The CTO revokes it when trusted publishing is set up.
- **Documentation and promotion.** The package has a `README.md` (install, usage, the flags, the known differences of decision 3, the limits and the benchmarks), a `CONTRIBUTING.md` and a security policy. The listing in the SCIP indexer list and the contact with the tsrs maintainers are outward-facing steps: the CTO approves each one ([CTX-1836](https://linear.app/ctxpipe/issue/CTX-1836)).
- **codesearch.** The codesearch image installs a released, pinned version, as it installs the other indexers. It does not build the indexer from the workspace. Thus a change of the indexer reaches codesearch only through a release and a pin change.

### 9. Features from the prior art

The rewrite takes these features from [daikonic-org/scip-tsrs](https://github.com/daikonic-org/scip-tsrs). Each one adds information that scip-typescript 0.6.2 does not write. None of them changes a symbol string, a range or a role:

- **Display names and kinds of all symbols.** `SymbolInformation.display_name` for each definition, and the display name and the kind of each local symbol.
- **External symbols.** `Index.external_symbols` holds the information (kind, display name, signature, documentation) of each global symbol that the index refers to and that no document of the index defines, for example a symbol of a dependency or of a `lib.*.d.ts` file.
- **Inherited documentation.** When a declaration has no JSDoc of its own, `documentation` comes from the documentation helper of `tsrs_ls`, which finds the comment of the base member and the parameter descriptions. JSDoc of the declaration itself always wins.
- **Relationships of inherited members.** A member that implements or overrides a member of a base type also gets the relationship when that member comes from a base of a base type. The checker resolves the bases.
- **Atomic output.** The indexer writes the index to a temporary file in the folder of the output, and then renames it. A run that stops never leaves a partial index at the output path.
- **Solution configs.** A `tsconfig.json` that has only project references and no files of its own indexes its references and is not an error (decision 7).

The parity harness compares symbols, ranges and roles. These additions are not differences there. The snapshot tests show them in separate lines, so that a review sees each addition.

The prior art is Apache-2.0. The rewrite can copy code from it. A copied function keeps a comment that names its source file and commit, and the `NOTICE` file names the project. The rewrite does not take its symbol changes (local symbol names in the symbol string, `key<N>:` members), because they break the symbol strings of scip-typescript (decision 3).

## The CTO's decision (2026-11-30)

The CTO selected our own rewrite. The prior art has few commits and few iterations, and our own package gives us control of the fixes.

- The internal name is `scip-tsrs`. The package is not published for now (decision 8).
- If a later decision publishes the package, it gets a new name first.
- The rewrite takes the features of the prior art that suit this design (decision 9).
- There is no contact with the maintainer of the prior art for now.

## Consequences

- codesearch indexes large TypeScript projects without the Node heap limit. In the spike, vscode `src` needed a quarter of the memory and a sixth of the time of scip-typescript. The Node heap logic stays only for scip-python, and for TypeScript projects that contain Svelte.
- The repository has its second Rust crate. CI gets a `cargo` check family and a crate age check. The codesearch image gets a cargo stage, so a change of the package rebuilds the codesearch image. The release workflow and the environment `package-release` come only with a publication.
- The indexer depends on the internals of tsrs. Each upgrade can need changes in `tsrs.rs`, and the snapshot tests and the parity harness show the effect of each upgrade.
- The output is not identical to scip-typescript. The parity report states each difference and its cause. Consumers that compare hover text between the two indexers see changes.
- Svelte projects stay on scip-typescript until a later decision.

## Alternatives considered

- **scip-typescript with a bigger heap.** vscode `src` needs 13.5 GB RSS. That is more than twice the memory of the production codesearch container. The heap fix of `nodeIndexerHeapMb` is still necessary for the other Node indexers, but it does not close this gap.
- **A port of scip-typescript to `typescript/sync` (TypeScript 7.1 API).** tsrs ships the same JavaScript client, so the port runs on typescript-go and on tsrs. But each checker query goes across a process boundary, and vscode `src` has about 9.7 million occurrences. The AST also lives in two processes. This was the fallback if the crates blocked the work, and the spike found that they do not.
- **The TypeScript 6 library names (`typescript 6.0.3`) for library symbols.** This gives more equal strings, but the name would be false: the declarations come from the TypeScript 7 libraries, and some are in other files (difference 1).
- **The full tsrs version as the version (for example `7.1.0-beta.tsrs6.1`).** Every tsrs version is a SemVer prerelease. Then `cargo install` and an npm range do not select a scip-tsrs release without an exact version. Also, `tsrsN` sorts as text, and that order is easy to get wrong. Decision 8 takes the TypeScript version of the pin and puts the full tsrs version into the metadata.
- **An independent SemVer (for example `0.1.0`).** It shows breaking changes, but it does not follow the tsrs version, as the epic requires.
- **Changesets and the release job of `deploy.yaml` as the publisher.** That job publishes each changed workspace package with `contents: write` and `id-token: write`, after it runs the build and test scripts of each package. It would publish the launcher before the platform packages exist, and a cargo build would run beside the publish credentials.
- **A contribution to the prior art.** One project in the ecosystem is better than two. But the prior art has few commits and one maintainer, and its symbol strings differ from scip-typescript on purpose. Our own rewrite gives us control of the fixes and of the parity.
- **A new scheme `scip-tsrs`.** Each consumer that maps the scheme `scip-typescript` would need a change, and cross-repository links between the two indexers would break.
- **More than one checker for the walk.** The output would then depend on the checker count. A measurement must show the same output first (decision 5).
- **A child process for each project, to free the memory.** `free_unshared_program` frees a program in the process, so a child process gives no memory benefit. codesearch can still start one process for each project, as it does now.
