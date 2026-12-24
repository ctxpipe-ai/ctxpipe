# Snapshot fixtures

The fixtures of the snapshot tests (`../snapshots.rs`, ADR-077 decision 7) come from [scip-typescript](https://github.com/sourcegraph/scip-typescript) version 0.6.2, commit `7f51391d9770c63be2449463c8eb89f98c9e1468`. scip-typescript is licensed under the Apache License, Version 2.0 (Copyright Sourcegraph, Inc.); see `../../LICENSE` and `../../NOTICE`.

- `input/` has the input projects of `snapshots/input/`.
- `output/` has the expected outputs of `snapshots/output/` that scip-typescript 0.6.2 wrote. Do not change them: they are the reference.
- The commit above is on `main` after the release of 0.6.2. It writes the hover text in `signature_documentation`. The npm package `@sourcegraph/scip-typescript@0.6.2`, which codesearch runs, writes it as the first entry of `documentation`. Thus the outputs of `syntax/src/overload.d.ts`, `syntax/src/surrogates.ts` and `multi-project/packages/a/src/index.ts`, which show the documentation, come from `snapshots/output/` of the npm package. The other outputs are the same in the commit and in the npm package.
- `node_modules/@types/` has the type packages that the inputs need. `snapshots/package.json` of scip-typescript installs them. Each folder has only the files that the test reads, byte-identical to the npm tarball, with the `package.json` and the `LICENSE` of the package. With them, the `react` and `syntax` outputs agree with 0.6.2.

  | Package | Version | `dist.integrity` (`npm view`) | License | Files | Reason |
  | --- | --- | --- | --- | --- | --- |
  | `@types/node` | 24.19.2 | `sha512-93d49wCWJkCyN87MxLpNN6KXPCwFw7bVUg79mGUV1OS40JGWwVCr8n61DXCSqz7CV6/VfPkb7xec7uP2M+QHWQ==` | MIT | `index.d.ts`, `globals.d.ts`, `console.d.ts`, `process.d.ts` | `syntax` reads it through `"types": ["node"]`. Its `index.d.ts` also adds library files (`/// <reference lib="es2020" />`). |
  | `@types/react` | 19.3.0 | `sha512-N0rFCuH9YoxG9/m61l9MfpJKfmLOVU0em7ipIz6TRgSSkvReLB9vL85GB+yr8Bs5leqpvg96JSwF4ZS1s4viQg==` | MIT | `index.d.ts`, `global.d.ts` | `react` imports `react`. |
  | `@sourcegraph/tsconfig` | 4.0.1 | `sha512-G/xsejsR84G5dj3kHJ7svKBo9E5tWl96rUHKP94Y2UDtA7BzUhAYbieM+b9ZUpIRt66h3+MlYbG5HK4UI2zDzw==` | MIT (its `package.json`; the tarball has no `LICENSE` file) | `tsconfig.json` | The root `tsconfig.json` of `invalid-package-json`, `npm-workspaces` and `pnpm-workspaces` extends it. Its `"moduleResolution": "node"` is an option that TypeScript 7 removed. |

  The `@sourcegraph/tsconfig` tarball has no `LICENSE` file, so its folder has none. Its `package.json` gives the MIT license.

  The root `.gitignore` ignores `node_modules`, with a negation for only this folder. Oxfmt, Oxlint and knip do not read it. A change to a file in a `node_modules` folder makes the merge gate run every check (`scripts/checks/gate.mjs`).
- `known-differences.txt` has the differences that the test accepts, each with its class from ADR-077 decision 3.
- The test gives each fixture the flags of `main.test.ts` of 0.6.2: `--infer-tsconfig` when it has no `tsconfig.json`, and the workspace flag of its `package.json`. `bin/pnpm` takes the place of `pnpm`: it writes what `pnpm ls -r --depth -1 --long --parseable` of pnpm 11 writes in each pnpm fixture. Thus the test needs no pnpm, and the `packageManager` field of a fixture does not make pnpm download another version. `bin/yarn` takes the place of `yarn` in the same way: it writes what `yarn --json workspaces list` of Yarn 2 and later writes in `multi-project`.
- Before `pnpm-workspaces`, the test makes the link `packages/b/node_modules/@example/a` that `pnpm install` in the `prepare` script of 0.6.2 makes. Before `multi-project`, it makes the links `node_modules/@example/a` and `node_modules/@example/b` to `packages/a` and `packages/b`, which `yarn install` makes. Git ignores them.
- `multi-project` has no `.svelte` files: the indexer does not index Svelte (ADR-077 decision 6, known difference 7). Its outputs of the `.svelte` files are not here.
- `additions.txt` has the additions (ADR-077, known difference 8 of decision 3). The snapshot shows each addition on a line of its own (`addition <field> <value>`), with the format option of the 0.6.2 field next to it: `display_name` and `enclosing_symbol` with `showKinds`. The external symbols of each fixture (ADR-077, decision 9) are lines of `additions.txt` too, one for each field. The comparison with 0.6.2 does not read these lines. The test fails when the additions are not those of `additions.txt`.

## Inputs that are not here

`svelte` is not here: the indexer does not index Svelte (ADR-077 decision 6, known difference 7).

## Update

`UPDATE_SNAPSHOTS=1 cargo test --locked --test snapshots` writes the scip-tsrs outputs to `actual/` (ignored by git), the differences that `known-differences.txt` does not have to `actual/unexplained.txt`, and the additions to `actual/additions.txt`. It never changes `output/`.
