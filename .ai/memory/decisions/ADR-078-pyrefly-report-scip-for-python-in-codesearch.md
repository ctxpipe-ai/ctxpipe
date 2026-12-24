# ADR-078: pyrefly `--report-scip` replaces scip-python in codesearch

**Status:** Accepted | **Date:** 2026-12-01 | **Tags:** codesearch, scip, python, pyrefly, security, release

Ticket: [CTX-1841](https://linear.app/ctxpipe/issue/CTX-1841). Epic: [CTX-1839](https://linear.app/ctxpipe/issue/CTX-1839). Evidence: the spike [CTX-1840](https://linear.app/ctxpipe/issue/CTX-1840). Decision: the CTO selected option A of the spike on 2026-12-01.

## Context

codesearch makes the Python code graph with scip-python 0.6.8 ([ADR-008](ADR-008-codesearch-zoekt-orchestration.md)). scip-python is a fork of pyright in Node. It keeps the full program, all its imports and the type caches in one Node heap until the end of the run. On zulip, it stops at the 2,126 MB heap (exit 134). A bigger heap is not a solution, because the codesearch container already peaks at 78% ([#810](https://github.com/ctxpipe-ai/ctxpipe/pull/810)).

The epic started as our own SCIP indexer in Rust, as [ADR-077](ADR-077-scip-tsrs-typescript-indexer-in-rust.md) does for TypeScript. No Rust port of pyright exists, so the spike measured the Rust Python type checkers:

- **pyrefly** (Meta, MIT). Since version 1.5.0 (2026-11-19), pyrefly has a native SCIP indexer: `pyrefly check --report-scip <file>`. It is marked experimental. It writes the symbol format of scip-python, with occurrences, `SymbolInformation` with documentation, `is_implementation` relationships, enclosing ranges and external symbols. GitHub releases have binaries for linux x86_64 and arm64 with SHA-256 files. Its library API and its `report` module are private.
- **ty** (Astral, MIT). Its crates are on crates.io as internal crates (0.0.x, weekly releases). The spike built a minimal indexer on them (about 900 lines).
- **zuban** is AGPL-3.0-only. Thus it is out.
- Two Rust indexers on ty are on GitHub (EUPL-1.2, and no license). The spike used no code from them.

The spike ran each tool once on the host, with no third-party packages and Python 3.11:

| Project | Indexer | Result | Wall time | Peak RSS |
| --- | --- | --- | ---: | ---: |
| zulip | scip-python 0.6.8, 2,126 MB heap | out of memory after 34 s | — | 2,360 MiB |
| zulip | scip-python 0.6.8, 16,000 MB heap | indexed | 41.9 s | 3,723 MiB |
| zulip | pyrefly 1.5.0, 32 threads | indexed | 0.73 s | 799 MiB |
| zulip | pyrefly 1.5.0, 1 thread | indexed | 6.0 s | 432 MiB |
| zulip | ty spike, 1 thread | indexed | 6.1 s | 866 MiB |
| django | scip-python 0.6.8, 16,000 MB heap | indexed | 57.9 s | 4,883 MiB |
| django | pyrefly 1.5.0, 32 threads | indexed | 1.0 s | 974 MiB |
| django | pyrefly 1.5.0, 1 thread | indexed | 11.3 s | 668 MiB |

The spike compared the occurrences by document, range and role, with scip-python (pyright) as the oracle. A **fallback local** is a `local N` of scip-python with no definition in its document: pyright found no declaration. Such an occurrence is useless for navigation (10% to 13% of the scip-python occurrences). The **named** share leaves them out:

| Project | Indexer | Same symbol, named | Different | Missing |
| --- | --- | ---: | ---: | ---: |
| zulip | pyrefly | 96.68% | 2.91% | 0.41% |
| django | pyrefly | 95.63% | 3.41% | 0.96% |
| zulip | ty spike | 96.92% | 1.33% | 1.75% |
| django | ty spike | 96.64% | 2.02% | 1.33% |

The ty spike copies the naming rules of scip-python, but pyrefly resolves more names: the ty spike misses about 3% of the references of pyrefly. pyrefly gives a real symbol for 47,000 (zulip) and 60,000 (django) fallback locals of scip-python. In the sampled differences, about half are errors of scip-python (for example `models.CharField` named `DateTimeField#`). The rest are naming policy (nested functions, special forms) and attributes or keyword arguments that pyrefly does not resolve.

These are the facts about pyrefly 1.5.0 that this design uses (source at tag `1.5.0`):

- Without a config, `pyrefly check` reads the config of the project (`pyrefly.toml`, `[tool.pyrefly]`) and migrates `[tool.mypy]` and pyright settings. With no config it uses the preset `basic`.
- **pyrefly can start programs that the checkout names.** It looks for an interpreter in a venv or a Pixi environment of the project and its parents (`.venv/bin/python`), and runs it with a query script. A project config can name an interpreter path or a discovery command (`python-interpreter-command`), and a custom build system whose query command pyrefly runs (`pyrefly_build`, `query/custom.rs`). The command line has priority over the config for the interpreter.
- `--config <file>` makes pyrefly use only that file for all files.
- `--skip-interpreter-query` with `--python-version` runs no interpreter.
- The exit code is 1 when the project has type errors, also when the index is complete. The preset `off` silences every error kind.
- `--threads 0` (the default) selects the thread count; `--threads 1` is sequential.

## Decision

### 1. pyrefly is the Python SCIP indexer of codesearch

codesearch runs `pyrefly check --report-scip` in place of scip-python. There is no ctxpipe package for Python SCIP. scip-python, its npm install and its Node heap logic go away. There is no feature flag and no fallback to scip-python.

### 2. The command line, and the config that codesearch owns

For each Python run, codesearch writes a pyrefly config file in the temp directory of the run (`indexer-cache`, outside the checkout), and runs this in the checkout:

```
pyrefly check --config <run config> --report-scip <shard>
  --skip-interpreter-query --python-version <fixed version>
  --threads <n> --output-format omit-errors --progress-bar no
```

- **The run config.** It sets the project root and the includes to the checkout (absolute paths), and sets the preset `off`. pyrefly applies its default excludes from the folder of the config file. With these defaults, a hidden folder above the checkout excludes every file. Thus the run config turns off the exclude heuristics (`disable-project-excludes-heuristics`) and lists the same default excludes (`node_modules`, `__pycache__`, `venv`, hidden folders) below the checkout. Its search path is the checkout only, its site-packages path is empty, and the search path heuristics of pyrefly are off (decision 3). The search path also has the import roots that pyright finds: the project folders (a folder with `setup.py`, `setup.cfg` or `pyproject.toml` and no `__init__.py` or `__init__.pyi`) and their `src` folders, and `<checkout>/src`, when such a folder is not a package. The roots come deepest first, and the checkout comes last. In the other order, one module has two names in one index (definitions `src.pkg.mod`, references `pkg.mod`). All roots are inside the checkout: the walk does not follow symlinks, skips the excluded folders, and reads at most 4 levels below the checkout. It has no interpreter and no build system. Thus the project's own pyrefly, mypy and pyright settings do not change the files or the severities.
- **The Python version.** `--python-version` is a constant in the code of codesearch. Its first value is the version that scip-python wrote in production (3.11: the bundled pyright of scip-python 0.6.8 writes `python-stdlib 3.11`, also with the Python 3.13 of the codesearch image), so that the symbols of the standard library (`python-stdlib <major.minor>`) stay the same. The constant changes only in a pull request that runs the accuracy harness, as a pin change does. A change of the base image does not change it.
- **Project name and version.** codesearch passes no `--report-scip-project-*` flag, as it passed none to scip-python. pyrefly takes them from `[project]` or `[tool.poetry]` of the root `pyproject.toml`, else `.`. scip-python used the Git commit as the version when the `pyproject.toml` had none. Thus the version of such a project changes from the commit SHA to `.`. The integration checks that no consumer reads that version (the backend maps only the scheme, `scip-python`, to the language).
- **Threads.** `--threads` is the CPU share of the SCIP slot. The integration measures the peak RSS for the chosen count on the largest harness repository. A Python run needs no heap flag.

### 3. The run starts no program from the checkout and indexes no source file outside it

The checkout is untrusted. The checkouts of all organizations are in one cache directory (`REPO_CACHE_DIR`), and the run config is in `indexer-cache` beside it. These rules make sure that pyrefly runs nothing from the checkout, and that pyrefly reads no Python source or stub file outside the checkout. Thus the index holds no symbol or documentation from such a file. The only files outside the checkout that pyrefly reads are the run config that codesearch writes, and the typeshed stubs that are bundled in the pinned binary.

- `--skip-interpreter-query` and `--python-version`: pyrefly runs no Python interpreter, not even the image's.
- `--config <run config>`: pyrefly reads no config from the checkout, so a config cannot name an interpreter, a discovery command or a build-system command.
- **The search path is the checkout only.** The run config sets `search-path` to the checkout (with the import roots inside the checkout first, decision 2), `site-package-path` to nothing, and `disable-search-path-heuristics`. Without this, pyrefly can add a fallback search path from each importing file up to `/`, which goes past the checkout into the other checkouts. The bundled typeshed of the binary stays the source of the standard library.
- **No symlink out of the checkout.** Before the run, codesearch looks for each symlink in the checkout whose real path is outside the checkout, with the rule of `src/domain/repositories/paths.ts`. pyrefly follows symlinks, and a search path does not stop that. When such a symlink exists, codesearch skips the Python run with the clean skip `symlink_outside_checkout` and an empty shard. The skip event names the symlinks. `runScipIndexer` does this check only for pyrefly: the other indexers run in the checkout sandbox (ADR-079), which reads only the checkout. The checkout mutex holds from the check to the end of the run. Zoekt still indexes the checkout.
- **The trap test.** A test proves these rules with a trap checkout:
  - a `.venv/bin/python`, and a project config with an interpreter command and a custom build-system command, each of which writes a marker file. The test fails when a marker exists after the run.
  - a module in a folder above the checkout that the checkout imports, both with an absolute import and with a relative import that climbs above the checkout root (`from ... import x`), and a symlink to a file outside the checkout. The test fails when a symbol or a documentation string of these files is in the index, or when the run with the symlink does not give an empty index.
- The trap test is a test of the codesearch image lane, beside the tests that run the real indexers (`scipIndexers.realIndexers.test.ts`). It runs in PR CI on each change to the pyrefly pin in `release-assets.txt`, to the run config or to the pyrefly command line. The accuracy harness (decision 6) does not replace it.
- If a new pyrefly version adds a way to start a program or to read a file, the test must cover it before the pin moves.

### 4. The exit code and the output

- Exit 0 and a non-empty shard: the run succeeded.
- Any other exit code fails the run, as for the other indexers. The preset `off` of the run config means that type errors do not change the exit code.
- A pyrefly crash (a Rust panic) gives a non-zero exit code, so a partial shard is never merged.

### 5. The pin

- `apps/codesearch/release-assets.txt` pins the pyrefly GitHub release archives for linux x86_64 and arm64 (glibc builds) by URL and SHA-256. The codesearch image extracts the binary, as for scip-go. The first pin is 1.5.0 (release published 2026-11-19; the assets have the same date):

  | Asset | SHA-256 |
  | --- | --- |
  | `https://github.com/pyrefly-org/pyrefly/releases/download/1.5.0/pyrefly-linux-x86_64.tar.gz` | `9ed9fe93a035c94aaf0934ec4246955b340d13031b01731b4d30091a19a5138c` |
  | `https://github.com/pyrefly-org/pyrefly/releases/download/1.5.0/pyrefly-linux-arm64.tar.gz` | `352e46f708963b23545a009a23c2f4e471e14f8d1bf08c0900e1e08b346893b5` |

- A pyrefly release must be on GitHub for at least 7 days before the pin moves to it. This is the rule of `minimumReleaseAge` in `pnpm-workspace.yaml`. A policy check in PR CI enforces it, as `check-cargo-lock-age.mjs` does for crates: for each release URL of an outside project that a pull request adds to `release-assets.txt`, it reads the GitHub release and the entry of the pinned asset. It fails when the release (`published_at`) or the asset (`updated_at`) is less than 7 days old, because a release asset can be replaced after the release. It also fails when it cannot find the asset. The releases of this repository (`codesearch-indexers-*`) are exempt, because the reviewed code of `main` makes them.
- A pin change is one pull request. It must carry a pass of the accuracy harness (decision 6) for the new version.

### 6. The accuracy harness and the bar for a version bump

The harness is in the repository, and it runs on the host through `factory`, not in PR CI, because it needs large checkouts and Node. A `factory` check runs it when the pin of pyrefly in `release-assets.txt` changes, so the merge gate has its pass.

- **Repositories.** Public Python repositories at fixed commits: zulip (`f6470bb378888dc5f274aafd426ee79880550dc5`), django, and more from the gortex set. The list is in the harness.
- **The candidate binary is untrusted.** The harness runs on an agent host. Before it runs a candidate pyrefly, it does the age check of decision 5 (the release and the asset are at least 7 days old) and checks the SHA-256 of the download against the line of the candidate in `release-assets.txt`. It refuses to run the binary when a check fails.
- **Runs.** For each repository: scip-python 0.6.8 (the oracle, with a 16,000 MB heap; its output can come from a cache keyed by the repository commit), the pinned pyrefly and the candidate pyrefly, each with the command line of decision 2.
- **Diff.** The `scip_diff` binary of ADR-077, moved from `packages/scip-tsrs` to its own crate `packages/scip-diff` so that both harnesses use one copy, with two options for Python: the columns change to characters with the source text (scip-python writes UTF-16 columns, pyrefly UTF-32), and the fallback locals have their own count.
- **Report.** For each repository and each version: the same, different, missing and extra shares, named and all, for definitions and references; the classes of differences; the peak RSS and the wall time. The report also compares the candidate with the pinned version.
- **The bar.** The candidate fails when, on a repository:
  - the named same share against scip-python is below 95% (the floor of the first switch, so that small losses of many bumps cannot add up), or
  - the named same share is more than 0.5 percentage points below that of the pinned version, or
  - the named missing share is more than 0.5 percentage points above that of the pinned version, or
  - the peak RSS is more than 25% above that of the pinned version, or
  - the run does not exit 0 with a non-empty index, or
  - the trap test of decision 3 fails.
- **The first switch** (pyrefly 1.5.0 against scip-python) needs a named same share of at least 95% on each harness repository, and no repository that scip-python indexes and pyrefly does not.

### 7. The known differences from scip-python

The harness report names each class. These are known now:

1. **Fallback locals.** Where pyright finds no declaration, scip-python writes a new local. pyrefly gives a real symbol in many such places, and in others it writes no occurrence.
2. **Nested functions.** pyrefly keeps the enclosing function in the descriptor (`AdminSite#admin_view().inner().(request)`). scip-python leaves it out (`AdminSite#inner().(request)`).
3. **Errors of scip-python.** For example, a Django field named as another field class, `patch.object` named `builtins/object#`, and doubled names (`ENOENT.ENOENT.`).
4. **Checker answers.** A keyword argument of a class constructor, a property, or an attribute on an inferred type can have another symbol or no occurrence.
5. **Project version.** `.` in place of the commit SHA when `pyproject.toml` has no version (decision 2).
6. **Unresolved third-party imports.** scip-python names them as a module of the project package. pyrefly writes a local.
7. **Module names in a `src` layout or a multi-package repository.** scip-python names a module under `src/` or a project folder by its path (`src.pkg.mod`, `zulip_bots.zulip_bots.lib`), pyrefly by its import name (`pkg.mod`, `zulip_bots.lib`). The symbols of such a repository change at its next index. The import names are the right ones for links between repositories. The harness compares such a repository with the `src.` prefix removed from the module names of scip-python.

The symbols keep the scheme `scip-python`, so the backend and other consumers map them to Python as before. After the switch, codesearch re-indexes each repository with pyrefly, so the symbols of one organization come from one tool.

### 8. Upstream contributions

The gaps that the harness finds go to pyrefly (pyrefly-org/pyrefly) as issues or pull requests ([CTX-1843](https://linear.app/ctxpipe/issue/CTX-1843)). Candidates: occurrences for attributes and keyword arguments that the report leaves out, and the exit code when the index is complete. Each issue, pull request or message to the maintainers is an outward-facing step: the CTO approves its exact text first. codesearch does not wait for a contribution: it uses the pinned release.

## Consequences

- codesearch indexes large Python repositories without the Node heap limit. On zulip, the peak RSS goes from more than the production heap to below 1 GiB, and the time from 42 s to less than 10 s.
- The Python symbols change in the classes of decision 7. A repository that codesearch indexed with scip-python gets the new symbols at its next index.
- codesearch depends on an experimental feature of pyrefly. Each upgrade must pass the harness and the trap test. A pyrefly release that breaks the report stays unpinned.
- The project's own type checker config no longer changes the Python index. scip-python read the pyright `include` and `exclude` of the project.
- The Node heap logic of codesearch stays only for scip-typescript. After ADR-077, scip-typescript runs only for projects with `.svelte` files.
- The ty spike code is not kept. `scip_diff` moves to `packages/scip-diff` and gets the two Python options.

## Alternatives considered

- **Our own package on the ty crates** (option B of the spike). It is possible: the minimal spike reached 96.6% to 96.9% named same share. But the remaining work (documentation, relationships, external symbols, threads) is work that pyrefly has done, the ty crates are internal with weekly releases, and a salsa patch release breaks them. The CTO did not select it.
- **pyrefly as a library in our own package.** Its library API and its `report` module are private and unstable, and pyrefly is a git dependency only.
- **scip-python with a bigger heap.** zulip needs 3.7 GB RSS, and django 4.9 GB. That does not fit beside the other users of the codesearch container.
- **The project's own pyrefly or mypy config.** It can give better import resolution in some projects, but it can make pyrefly start a program from the checkout (decision 3), and it can change the files and the exit code. codesearch owns the config instead.
- **The image's Python interpreter for the version and the site-packages.** It gives the same version, but pyrefly then runs a program during each index, the site-packages of the image hold no project dependency, and a change of the base image can change the symbols. A fixed version is simpler and runs nothing.
- **A sandbox for the pyrefly process** (a mount namespace that shows only the checkout). It stops all reads outside the checkout, also for a way that pyrefly adds later. It needs a sandbox tool in the image and on each host, so this ADR uses the search path and the symlink check. The other SCIP indexers of codesearch also follow symlinks; a sandbox for all of them is separate work.
- **zuban.** AGPL-3.0-only.
