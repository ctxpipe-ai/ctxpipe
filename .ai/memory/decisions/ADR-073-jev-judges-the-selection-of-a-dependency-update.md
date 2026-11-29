# ADR-073: Jev judges the selection of a dependency update, on evidence by used export

**Status:** Accepted | **Date:** 2026-11-25 | **Tags:** ci, testing, factory, models

## Context

On a dependency update, the selector of the merge gate and of `factory check` must keep the checks that can find a real break, and as few others as it can ([ADR-062](ADR-062-checks-run-before-merge-not-on-main.md)). Until this decision, a Claude Haiku call with no tools judged each group of tests and screenshots that import the changed package. It got the versions, the release notes or a cut diff of the package code (6,000 characters for each package), and a prompt that pushed to "yes". Its answer had no confidence, so no threshold could be tuned.

Two misses showed the cost:

- PR #1043 moved zod 4.6.5 to 4.6.7. The LLM stage dropped `scope-caps.test.ts`, and `main` failed two backend tests ([CTX-1568](https://linear.app/ctxpipe/issue/CTX-1568)).
- The labeled set of [CTX-1602](https://linear.app/ctxpipe/issue/CTX-1602) tested PR #1070 (`@tanstack/charts` 0.15 to 1.5). The new library makes the chart stories throw. The selector kept their screenshots. It dropped 61 to 63 of their play and required story checks in each run. Recall on the regressions of that update was about 0.52.

The CTO, 2026-11-24: "We were using LLM because of the ability to use tools, otherwise we would use Jev to do the judgment with reliable confidence levels." Jev 1.14 (TypeSafe, through the OpenRouter Decisions API) answers a yes/no question with a probability. TypeSafe is a trusted provider ([ADR-070](ADR-070-model-calls-go-only-to-trusted-providers.md)), and the visual critic already uses Jev ([ADR-063](ADR-063-visual-critic-decides-with-jev.md)).

## Decision

1. **The factory gathers the evidence, with no model.**
   - For each group, it finds the exports of the changed package that the group's own modules use: named imports, the default import, and namespace members such as `z.union`.
   - It gives the diff of the declarations that those exports reach, types and code. This includes changed packages of the dependency tree.
   - It adds the lines of the importing modules that use those exports.
   - The budget is large: up to 400,000 characters for each group. Jev is cheap.
   - When the factory cannot find the used exports or the diff, it keeps the group (fail wide).
2. **Jev judges each group.** One yes/no question for each group, with its evidence. A group with a probability of 0.3 or more is kept. With no Jev answer (no key, an error, a timeout), the group is kept.
3. **The threshold comes from labeled cases, not from a guess.**
   - `factory eval selection:deps` builds labels from facts. It runs the checks that the update reaches at the old and at the new package versions, with the same source tree.
   - A check that passes at the old versions and fails at the new is a regression. A screenshot whose pixels change is a regression too.
   - A check that fails only at the old versions is `needs-new`. It is not a regression.
   - The bake-off used three labeled cases (#1043, #1070, #1092), with 3 runs each. Only thresholds 0.2 and 0.3 kept every regression in every run. Threshold 0.3 selected about a third fewer checks.
   - The old LLM judge missed regressions in each run of #1070. The LLM judge with the new evidence missed one regression on #1043.
4. **Run the eval again** for each change of the question, the evidence, the threshold or the model, as rule 7 of ADR-063 does for the visual critic. It runs on the host, never in CI.
5. **ctxpipe pins a factory release** that has this default. `.github/merge-gate.json` holds the pin; each revision below names the factory PR of its release.

## Revision 2026-11-25: test groups by the nearest importing module

Jev judges the test checks of a changed package in groups by the nearest module that imports the package, as Jev does for the screenshot checks (factory PR #697, `2beb6e49`). ctxpipe pinned that release. Before, the test groups were by the folder of that module. A bake-off on four labeled cases (#1043, #1068, #1070, #1092; 3 runs each, 9 for threshold 0.4) applied the rule of decision 3:

- Thresholds 0.2 and 0.3 by module kept every regression in every run. Threshold 0.3 selected fewer checks.
- Threshold 0.4 by module missed `scope-caps.test.ts` of #1043 in 4 of 9 runs. Jev gave its group 0.37 to 0.45.
- On #1043, 0.3 by module selects 349 to 540 checks; 0.3 by folder selected 482 to 648. On the other cases the counts are about the same.

Most of the checks that stay on #1043 do not come from the grouping. A group of 149 backend tests imports `@modelcontextprotocol/sdk` through a type-only import that the evidence step cannot resolve, so the group stays (fail wide). 163 required stories get a probability of 0.30 to 0.31. The revision of 2026-11-26 gives better evidence for these groups.

## Revision 2026-11-26: evidence for type-only imports, CommonJS and new dependencies

The evidence step finds more of the code that a group uses (factory PR #728, `031f4b6c`):

- An `exports` condition falls through to the next condition when its file is missing, as TypeScript does. Thus a type-only import such as `import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"` now resolves.
- The walk follows a dependency that is new in the tree, a name with several versions, and an unchanged package that re-exports a changed one.
- The step reads CommonJS exports (`exports.x =`, `__exportStar`, `module.exports`).

Groups with no evidence went from 25 (202 checks) to 3 (3 checks) on #1043, and from 94 to 29 on #1068. The 29 groups that stay import a package whose entry is one UMD bundle, so they stay kept (fail wide).

A bake-off on five labeled cases (#1041, #1043, #1068, #1070, #1092; 3 runs each, threshold 0.3) kept every regression in every run. On #1043, the release before this revision selected 395–589 checks in this bake-off, and this release selects 288–456 checks. (The range of the release before differs from the 349–540 of the revision of 2026-11-25 because Jev answers differ from run to run near the threshold.)

## Revision 2026-11-27: a dependency whose copy splits keeps its group

A sixth labeled case found a miss. PR #1099 moved `dockerode` 4.0.12 to 5.0.1 in `apps/backend`. Before the update, `apps/backend` and its dependency `@tanstack/ai-sandbox-docker` shared one copy of `dockerode`. After it, the backend has 5.0.1, and `@tanstack/ai-sandbox-docker` keeps 4.0.12. A test setup patches `Docker.prototype.createContainer` of the backend copy only. Thus the containers that the sandbox package creates get no owner label, and `test-containers.contract.test.ts` fails.

The code of `dockerode` hardly changed, so the evidence showed no relevant change, and Jev gave the group 0.12. The break is in the lockfile, not in the package code.

Rule (factory PR #762, `49c9c1b1`): when a project and one of its direct dependencies shared one copy of the changed package before the update, and hold different copies after it, a group whose modules also import that dependency gets evidence `none`. Such a group stays (fail wide, decision 1). ctxpipe pins that release.

A bake-off on the six labeled cases (#1041, #1043, #1068, #1070, #1092, #1099; 3 runs each, threshold 0.3) kept every regression in every run. Before the rule, #1099 had recall 0 in each run. The rule changed groups only on #1099 (17 groups, 256 checks; 16 of them were already kept). On the other five cases, the counts changed only by the variance from run to run.

## Revision 2026-11-29: a patch change is a change of the patched package

PR #1169 (TanStack AI 1.x) changed two patch files and the `patchedDependencies` of the lockfile and of `pnpm-workspace.yaml`. The package rule read each `patchedDependencies` change as "cannot read", so it selected whole lanes: all 2,550 checks before the LLM stage, about 950 after it, with 795 screenshots, and Jev judged no group.

Rule (factory PR #782, `01de6ab8`):

- An added, changed or removed patch of `name@version` is a change of that package. Then the package rule selects its importers, and Jev judges them.
- The evidence of such a group holds the diff of the old and the new patch file, in at most half of the evidence budget. A patch file that the step cannot read gives evidence `none` (fail wide).
- A patch with no exact version, and each other section or key that the step cannot read, keeps the whole-lane rule.
- The migration rule also names the tables of the statements in a `DO $$ ... $$` block. `EXECUTE`, a function call that can write, and a body that the step could read differently from PostgreSQL keep the whole lane.

On the #1169 diff, the selection went from about 950 checks (795 screenshots) to about 210 checks (67 screenshots), and Jev judged 8 groups. A bake-off on the six labeled cases (3 runs each, threshold 0.3) kept every regression in every run. ctxpipe pins that release.

## Revision 2026-11-29: a package version that is not on the host comes from the registry

The CI job "Merge gate LLM selection" installs no packages: it holds the model key and runs no repository script. Thus the evidence step found neither version of a changed package on the runner, every group got evidence `none`, and Jev made no call in CI (measured on ctxpipe PR #1205). The bake-offs above ran on a host with a pnpm store, so they did not show this.

Rule (factory PR #789, `15932099`): when a version is not on the host, the factory fetches its tarball from `https://registry.npmjs.org/` only, with no credential and no redirect. It verifies the tarball against the integrity of the lockfile entry before it reads any byte, unpacks only code, type declarations, `package.json` and changelogs as data, and caches the copy. No package code runs. A scope that an npm configuration sends to another registry, a missing or weak integrity, a failed fetch or a tar entry that leaves the folder gives evidence `none` (fail wide).

On #1205 in a setup like CI, Jev judged the 2 groups (2 calls, $0.0001), and the fetch took about 1 s. On #1043 with no store, the factory fetched 51 versions in about 9 s, and the evidence of all 208 groups was the same as with the store. A bake-off on the six labeled cases kept every regression in every run. ctxpipe pins that release.

## Revision 2026-11-29: the model picks the hard cases of a kept test group of more than 200 checks

On PR #1169 (TanStack AI 1.x), a test group that Jev keeps can be large: one kept group has 178 tests. Before this revision, each kept group ran whole, also on factory `main`. The CTO's goal is a small set of checks that finds the real breaks, with no full run of a group only because it is large.

Rule (factory PR #810, `1f2a89ed`):

- Jev still decides each group: drop below 0.3, else keep. A group with no evidence or no Jev answer stays (fail wide, decisions 1 and 2).
- A kept test group of more than 200 checks goes to one `DEPENDENCY` call of the LLM stage. The call gets the evidence that Jev saw and the modules of each member that import the package. The group keeps the checks that the model keeps (its hard cases). The backstop of one check for each lane and the floor apply after the stage.
- A kept test group of 200 checks or fewer stays whole, with no call. A call with no answer (an error, a timeout) keeps its group whole.
- Screenshot groups stay out of this rule: Jev judges them in the intent step, and a screenshot shows only its own pixels.

Why 200:

- When a library breaks a component, each check of its group can fail. A chart play group of #1070 has 51 checks, and a limit of 50 or less lost its regressions in each run.
- At a limit of 100, the pick inside the 178-test group of #1169 dropped a regression (`semantic-merge.contract.test.ts`) in 2 of 8 runs. At 200, both groups stay whole.

A bake-off on seven labeled cases (#1041, #1043, #1068, #1070, #1092, #1099, and #1169 as the seventh case; 3 runs each, threshold 0.3) kept every regression in every run. The selected checks, factory `main` before this release (`88262e72`, the release that ctxpipe pinned before has the same selection) against this release:

| Case | Regressions | `main` | This release |
| --- | --- | --- | --- |
| #1041 | 0 | 1381–1386 | 883–891 |
| #1043 | 2 | 292–299 | 343–383 |
| #1068 | 0 | 895–1309 | 895–899 |
| #1070 | 130 | 1138–1177 | 665–846 |
| #1092 | 3 | 897–902 | 900–908 |
| #1099 | 1 | 399–400 | 399–400 |
| #1169 | 31 | 563–566 | 563–566 |

The screenshot counts did not change (for example 796 on #1092 and 67 on #1169). Kept test groups of more than 200 checks go to the model pick on #1041 (503 and 546 tests), #1068 (457) and #1070 (547). The checks drop on #1041 and #1070. On #1068 the low end stays at 895 checks, and no run of the release has a high count such as the 1309 of one `main` run. On #1043, #1092, #1099 and #1169, no kept group has more than 200 checks, so the selection is the same rule as on `main`; the range of #1043 (343–383) is in the run-to-run range of Jev answers near the threshold (288–456 in the revision of 2026-11-26). The labeled case of #1169 is built at commit `67879607` of that PR, after ctxpipe #1207, and reaches 565 checks; `main` selects 563–566 of them. The patch revision measured an earlier diff of the PR, before #1207, and selected about 210 checks; this bake-off does not compare with that number. The model and Jev cost of the bake-off was $4.11. ctxpipe pins that release.

Known limit: a kept group of more than 200 checks with a wide API break can still lose a regression in the model pick. Each change of the limit, the prompt or the model needs the eval again (decision 4).

## Consequences

- Some dependency updates keep more checks than before. On #1043, Jev keeps about 290 to 460 checks; the old judge kept about 65. The old judge found both regressions of that case, but by chance.
- The probabilities of the regression groups are near the threshold. With the test groups by module, Jev gave the group of `scope-caps.test.ts` (#1043) 0.37 to 0.45, and the #1070 chart play groups 0.46 to 0.51. Seven labeled cases are few. More cases make the threshold safer. Each label build takes about 3 hours.
- The evidence (code of public npm packages and of the public ctxpipe repo) goes to TypeSafe through OpenRouter, with `data_collection: "deny"`.
- A host with no OpenRouter key keeps every judged group. It selects more than CI, never fewer.
- With an explicit `--llm-provider claude-cli`, the judge is off unless the operator gives `--package-judge jev`. Thus a local run sends no code to OpenRouter without that option.
