# Snapshot fixtures

The fixtures of the snapshot tests (`../snapshots.rs`, ADR-077 decision 7) come from [scip-typescript](https://github.com/sourcegraph/scip-typescript) version 0.6.2, commit `7f51391d9770c63be2449463c8eb89f98c9e1468`. scip-typescript is licensed under the Apache License, Version 2.0 (Copyright Sourcegraph, Inc.); see `../../LICENSE` and `../../NOTICE`.

- `input/` has the input projects of `snapshots/input/`.
- `output/` has the expected outputs of `snapshots/output/` that scip-typescript 0.6.2 wrote. Do not change them: they are the reference.
- `node_modules/@types/` has the type packages that the inputs need. `snapshots/package.json` of scip-typescript installs them. Each folder has only the files that the test reads, byte-identical to the npm tarball, with the `package.json` and the `LICENSE` of the package. With them, the `react` and `syntax` outputs agree with 0.6.2.

  | Package | Version | `dist.integrity` (`npm view`) | License | Files | Reason |
  | --- | --- | --- | --- | --- | --- |
  | `@types/node` | 24.19.2 | `sha512-93d49wCWJkCyN87MxLpNN6KXPCwFw7bVUg79mGUV1OS40JGWwVCr8n61DXCSqz7CV6/VfPkb7xec7uP2M+QHWQ==` | MIT | `index.d.ts`, `globals.d.ts`, `console.d.ts`, `process.d.ts` | `syntax` reads it through `"types": ["node"]`. Its `index.d.ts` also adds library files (`/// <reference lib="es2020" />`). |
  | `@types/react` | 19.3.0 | `sha512-N0rFCuH9YoxG9/m61l9MfpJKfmLOVU0em7ipIz6TRgSSkvReLB9vL85GB+yr8Bs5leqpvg96JSwF4ZS1s4viQg==` | MIT | `index.d.ts`, `global.d.ts` | `react` imports `react`. |
  | `@sourcegraph/tsconfig` | 4.0.1 | `sha512-G/xsejsR84G5dj3kHJ7svKBo9E5tWl96rUHKP94Y2UDtA7BzUhAYbieM+b9ZUpIRt66h3+MlYbG5HK4UI2zDzw==` | MIT (its `package.json`; the tarball has no `LICENSE` file) | `tsconfig.json` | The root `tsconfig.json` of `invalid-package-json`, `npm-workspaces` and `pnpm-workspaces` extends it. Its `"moduleResolution": "node"` is an option that TypeScript 7 removed. |

  The `@sourcegraph/tsconfig` tarball has no `LICENSE` file, so its folder has none. Its `package.json` gives the MIT license.

  The root `.gitignore` ignores `node_modules`, with a negation for only this folder. Oxfmt, Oxlint and knip do not read it. A change to a file in a `node_modules` folder makes the merge gate run every check (`scripts/checks/gate.mjs`).
- `known-differences.txt` has the differences that the test accepts, each with its class from ADR-077 decision 3.
- The test gives each fixture the flags of `main.test.ts` of 0.6.2: `--infer-tsconfig` when it has no `tsconfig.json`, and the workspace flag of its `package.json`. `bin/pnpm` takes the place of `pnpm`: it writes what `pnpm ls -r --depth -1 --long --parseable` of pnpm 11 writes in each pnpm fixture. Thus the test needs no pnpm, and the `packageManager` field of a fixture does not make pnpm download another version.
- Before `pnpm-workspaces`, the test makes the link `packages/b/node_modules/@example/a` that `pnpm install` in the `prepare` script of 0.6.2 makes. Git ignores it.

## Inputs that are not here yet

These fixtures of 0.6.2 need features that the indexer does not have yet. The ticket that adds the feature also adds the fixture.

| Fixture | Needs | Comes with |
| --- | --- | --- |
| `diagnostics` | diagnostics (`@deprecated`) | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) |
| `prototype-members` | JavaScript prototype assignments, documentation | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) |
| `syntax/src/surrogates.ts` | documentation, prototype assignments | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) |
| `syntax/src/overload.d.ts` | documentation | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) |
| `syntax/src/inheritance.ts`, `conflicting-const-interface.ts`, `symbol-kinds.ts` | relationships | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) |
| `multi-project` without its `.svelte` files | documentation (`showDocs`); a `bin/yarn` that writes what `yarn --json workspaces list` writes for `--yarn-workspaces`; the links `node_modules/@example/a` and `node_modules/@example/b` (to `packages/a` and `packages/b`) that `yarn install` makes | [CTX-1830](https://linear.app/ctxpipe/issue/CTX-1830) part 2 (after CTX-1830 part 1 and CTX-1831) |

`svelte` is not here: the indexer does not index Svelte (ADR-077 decision 6, known difference 7).

## Update

`UPDATE_SNAPSHOTS=1 cargo test --locked --test snapshots` writes the scip-tsrs outputs to `actual/` (ignored by git), and the differences that `known-differences.txt` does not have to `actual/unexplained.txt`. It never changes `output/`.
