# ADR-064: The base revision decides the merge gate

**Status:** Accepted | **Date:** 2026-11-14 | **Tags:** ci, testing, factory, security

## Context

The merge gate ([`scripts/checks/README.md`](../../../scripts/checks/README.md), Merge gate; [ADR-062](ADR-062-checks-run-before-merge-not-on-main.md)) decides which checks a pull request must pass. Its jobs ran the gate code and read the pin of the PR checkout. Thus a PR that changed the gate code would decide its own selection, and every change to a gate input gave a full run. A full run costs about $1.00 to $1.20, and a gated run $0.06 to $0.17. About 1 in 9 PR runs was full for this reason, and close to half on days of CI work.

The threat is a change to the gate that removes a check from the selection of its own PR: a fault, or an agent that wants its PR to pass. The gate is not a control against a hostile author. GitHub runs the `pull_request` workflow of the merge revision, so a PR can change any job of `ci.yaml`. The root package scripts also run in the manifest job. The review critics and a person are the controls for those changes.

## Decision

- **The gate code and the pin come from the base revision.** The merge revision of a PR has `main` as its first parent. The manifest, plan and Merge gate jobs run `scripts/checks/gate.mjs` and read `.github/merge-gate.json` of the first parent (`git archive` to `$RUNNER_TEMP/gate`). The select, LLM and critics jobs hold a credential, so they read only the pin of the first parent. PR Deploy reads the mode of the base too. For a PR that does not change the gate, this is the same code.
- **The mode leaves the manifest job as an output.** The base gate code decides it before any PR code runs in that job, so later PR code cannot change it.
- **A gate input that no job of the PR run executes runs the selector.** These are `merge-gate.json`, `gate.mjs`, `plan.mjs`, `shard.mjs`, `schema.mjs` and `schema/*.json`. A test checks that no other source file imports or reads them. The new pin first selects the runs after the merge. The plan runs every test of the CI scripts (`policy:tests-*`) for such a change, so the LLM stage cannot drop a test of the changed gate code. Their keys hold the changed file, so a stored pass stays a hit.
- **A check of a job-scoped `ci.yaml` change gets no PR store hit.** An earlier run of the PR can have run it with another `ci.yaml` under the same key.
- **The other gate inputs keep the full run.** `ci.yaml` outside the steps of check jobs and `.github/actions/**` run from the PR, and only a full run proves a changed job graph. A module that lists and runs a family (`projects.mjs`, `evals.mjs`, `lanes.mjs`, `storybook.mjs`) decides which checks exist in its own run. A reference listing with the base code would run in the manifest job after PR code, so the PR could change what it reads. `list.mjs`, `families.mjs`, `run.mjs`, `selected.mjs`, `rerun-failed.mjs`, `log.mjs`, `prerequisites.mjs`, `visual.mjs`, `toolchain.mjs`, the trace files, the `scripts/ci` runners and data files, `.npmrc` and the list-time files outside `scripts/checks/` make or run the checks of several families or change every key.

## Consequences

- A PR that changes only the gate code, the schemas or the pin gets a gated run with the tests of the CI scripts.
- A change to the interface between `plan.json` and `selected.mjs` keeps working: the base writes the plan, and `selected.mjs` is a full-run input.
- A gate change that needs its own gate to pass cannot pass in its PR. Its run uses the base gate, or it is full.
- A new pin is not tried on its own PR. When it fails after the merge, the select job fails, and the runs are full until a fix. The factory repo tests each release.
- A check of a job-scoped `ci.yaml` change runs again on each push of its PR.

## Revision 2026-11-16: a definition change reuses the passes of its author

The product owner decided this on 2026-11-16. Checks run first on the agent host, with the result store. A CI run should get a hit for each check that `factory check` ran. Before this revision, a change to a gate input gave a full run, which reuses no stored pass. In 46.5 hours of PR runs, 23 runs were full. 7 of them changed only the baseline of one policy check.

The threat is the threat of this ADR: a fault, or an agent that wants its PR to pass, changes how checks are listed, run or keyed. Then a check that fails is gone from the selection, or a pass of its old definition counts.

- **A change to a definition of checks runs the selector.** The definitions are:
  - `list.mjs`, the family modules, `log.mjs` and the trace files;
  - `non-portable.json`;
  - the runner scripts `test-suite.mjs` and `storybook-play.mjs`, and the data files that they read;
  - the list-time files outside `scripts/checks/`, with the Storybook `main.ts`.
- **The key of each check that a definition can change holds it.** A Vitest or Storybook key holds `run.mjs` and its import closure, which has each family module. A project key holds `projects.mjs`. A data file is an input of its readers. Thus a pass of the old definition misses. A pass that the author stored with the new definition is a hit.
- **The base revision lists the same tree.** A PR could drop a check from its listing. It could also leave an input out of an entry, so that the key equals an old one. Thus the job Merge gate base listing lists the merge tree with the code and the dependencies of the base revision. Before any step runs a program of the checkout, the base versions replace the list-time files and each file that decides the tools and the install. The install uses a new store and no cache. The files of the PR are only data. The job uploads the listing with its artifact id as an output.
- **The plan compares the two listings.** The run is full in these cases:
  - Only the base listing gives a check. The exception is a Vitest test file that the PR adds: the base lists one check for it, and the PR lists one check for it in another lane that has a CI job. That check then counts as changed.
  - A listing gives an id twice.
  - The own inputs of a check changed.
  - A check whose definition changed is in no selection, for example because the PR made it stochastic.
- **A stored pass counts for a check whose definition changed only when its key proves the new definition.** Else the check runs in CI. The key does not prove it when it does not hold each changed definition (for example `list.mjs`), or when the new entry leaves out something that the key held, such as the platform of a native program, or when it holds the platform. A check whose definition changed is a check whose entry differs in a field other than `intent` and `inputs`, a check with fewer inputs, or a check that only the PR listing gives. More inputs only widen a key, so they keep the hit.
- **The LLM stage decides such a run, as for a runner file.** It cannot drop a test of the CI scripts or a check whose definition changed. Each job that runs checks of a changed family keeps at least one of them.
- **A data file of one check is a lane input.** Examples are `module-scope-values-baseline.json` and `page-story-exemptions.json`. Only the script of its own check reads it, and the key of that check holds it. `gate.mjs` names these files, so a new data file is a gate input until a person adds it.
- **Some `ci.yaml` steps of jobs without checks keep the selector.** No pull_request runs the nightly, trace, Results writer and layer cache jobs, so no PR run proves their steps. Each PR run runs the steps of Migrations in the same way. A change to another key of these jobs, such as `if:`, gives the full run.
- **These inputs keep the full run.**
  - `run.mjs`, `families.mjs`, `scripts/checks/prerequisites.mjs`, `scripts/ci/vitest-launch.mjs` and `scripts/ci/prerequisites.mjs` run the checks of every family. A project key does not hold them.
  - Each check that runs in CI runs through `selected.mjs` and `rerun-failed.mjs`.
  - The record of `toolchain.mjs` is part of each key.
  - The manifest job installs with `.npmrc` before it lists.
  - Node loads a package from a committed `node_modules/` folder.
  - `.github/actions/**` and the other `ci.yaml` changes set up jobs in a way that no key holds.

### Consequences of the revision

- A definition change selects each check whose key holds the changed file. For a change to a family module, that is about 2,400 checks, because each Vitest and Storybook key holds `run.mjs`. CI runs only the checks that the author did not store.
- A change to a definition that also changes many check ids, such as a move of test files to another lane, gives a full run.
- A gated run proves the gated path of each check. The full-run path (`test-suite.mjs`, the screenshot job of a full run) is proven by the full nightly run on `main` (ADR-062).
- A project key does not hold `run.mjs`. To add it would let a change to the runner files reuse passes too, but every key would then change with any change to a family module.

## Revision 2026-11-23: a change to a runner file runs the selector

The CTO decided this on 2026-11-23 ([CTX-1556](https://linear.app/ctxpipe/issue/CTX-1556)). A PR changed 7 lines of `run.mjs`. Its CI run was full, and `factory check` ran almost every check on the agent host for about 2 hours before the push. A full run does not stop a hostile runner either: the check jobs run the runner of the PR in both modes. It protects against a runner fault. A smaller floor finds such a fault.

- **The runner files run the selector.** They are `run.mjs`, `selected.mjs`, `rerun-failed.mjs` and `scripts/ci/prerequisites.mjs`. No code that lists checks imports them, and a test keeps this true. Thus a runner change cannot change which checks exist or the entry of a check, and the base listing does not need to compare it.
- **The LLM stage decides.** The selector selects each check whose key holds the changed file, and the LLM stage keeps only the checks that the change can break.
- **A floor that the LLM stage cannot drop.** The plan runs every test of the CI scripts, which test the runner. Each job that runs checks through the runner must run at least one check. A job without one gets a canary: its check with the fewest seconds in the trace. A canary accepts no stored pass, so CI runs it with the runner of the PR.
- **These inputs keep the full run.** `families.mjs`, `scripts/checks/prerequisites.mjs` and `scripts/ci/vitest-launch.mjs` run checks, but the listing imports them too. `toolchain.mjs` is part of each key.

### Consequences of the runner revision

- A runner fault that the LLM stage does not foresee and that no canary or test of the CI scripts finds reaches `main`. The full nightly run on `main` finds it (ADR-062).
- A screenshot check has `selectAll`, so a model step cannot drop it. The listing names the runner files of a check (`runnerInputs`), and the factory release that ctxpipe pins since CTX-1556 lets the LLM stage drop a screenshot check that only a runner input reached. Since [CTX-1557](https://linear.app/ctxpipe/issue/CTX-1557), `.node-version` is a runner input of the screenshot lane too (`laneRunnerInputs` in `runner-inputs.mjs` has the evidence), and the pinned factory release gives the same reason to a `package.json` change that only runs a check (`version`, `engines`, `packageManager`, a script outside each build and install).
- `selected.mjs` is no longer a full-run input. A PR that changes how it reads `plan.json` meets the plan of the base revision in its own run. A mismatch fails the run, because the merge gate needs a record for each planned check.
- A canary is a real check of the job, so a flaky canary can fail the run. Its job runs a failed canary with a stored pass once more (Contradiction rule). In a gated run the upgrade job also runs its checks through `selected.mjs`, so this holds for an upgrade canary too ([CTX-1557](https://linear.app/ctxpipe/issue/CTX-1557)).

## Revision 2026-11-23: a pass of the PR head carries over the change of main

The CTO decided this on 2026-11-23 ([CTX-1574](https://linear.app/ctxpipe/issue/CTX-1574)). CI keys the merge revision of a PR. A PR changed only `scripts/checks`, and `factory check` stored 47 portable passes on its head. Then `main` merged a lockfile change. Each key holds the whole lockfile, so the CI run of the PR got no hit and ran all 49 selected checks again.

- **Main-delta carry.** For a selected check with no hit at the merge revision, the select job looks up its key on the tree of the PR head, with the same rules and the toolchain record of CI. The LLM job selects on main's delta: the merge revision against the PR head, with the deterministic layers and the LLM stage. When the head key has an accepted pass and main's delta omits the check, the pass counts as a hit of the class `carry`, with its own class and its head key.
- **The base revision decides the carry.** `plan.mjs` of the base revision joins the two records, and the selector release is the pin of the base revision. The select and LLM jobs run no PR code, and the plan reads their records only by the artifact ids that they give. A change to the steps of a gate job gives the full run. Thus a PR cannot change how its own carry is decided.
- **The trust of the stored pass stays.** An `agent` pass carries only with `acceptAgentResults`, and a `pr` pass of an earlier run of the PR at the head key only with `acceptPrResults`. A quarantined key at the head or at the merge revision carries nothing. When a check with a head pass runs and fails, the PR store quarantines its head key.
- **A fallback carries nothing.** A failed lookup of the head, a failed or invalid selection of main's delta, or a fallback of its LLM stage or package intent step gives no carry, and the checks run.

### Consequences of the carry revision

- A fault that only the change of the PR and the change of `main` together give, in a check that the change of `main` alone does not reach, can pass the gate. The nightly run on `main` finds it (ADR-062). The selection of main's delta uses the import graph of the merge revision, so a change of the PR that makes a check import a file that `main` changed still selects that check.
- Main's delta decides no mode. A change of `main` to a full-run input gives no full run of the PR. The deterministic layers of main's delta select each check whose key holds such a file, and the LLM stage can drop such a check (with the dependency rule of the hard cases). A check whose key does not hold the file reuses a pass, as a hit does.
- A PR run whose `main` moved makes one more model call, and its select job takes about 10 to 25 seconds more.
- A definition change gets no carry, because the base listing covers only the merge revision, not the PR head that the pass comes from.

## Revision 2026-11-28: a patch change is a definition of checks

The CTO decided this on 2026-11-28. PR #1169 moved the TanStack AI packages to 1.x and changed three files in `patches/`. All 7 of its CI runs were full: up to about 240 runner minutes for each run, and 1,320 runner minutes in total. The mode record of each run gave `gate inputs changed:` with only the three patch files. Without them, `decideMode` gave the selector for the same diff, with `scripts/ci/pins.json` as a definition of checks.

The rule had this reason: the manifest job installs with the patches of the PR before it lists the checks. But the controls of the 2026-11-16 revision already guard that case:

- **The base listing guards the listing.** The job Merge gate base listing removes `patches/` with the other install files, installs the dependencies of the base revision, and lists the same tree. A patch to a package that `list.mjs` loads, such as Vitest or Storybook, can change the listing of the PR. Then the plan finds a difference (`definitionChanges` in `plan.mjs`) and gives the full run or runs the changed checks.
- **The keys guard the results.** The pnpm lockfile records a `patch_hash` for each patched package, and a frozen install fails when a patch does not match it. Each Vitest, Storybook, project and screenshot key holds the lockfile. Thus a patch change misses each stored pass of the old patch.

The decision:

- **A file in `patches/` is a definition of checks.** A change to one runs the selector, and `definitions` in the mode record names it. The base listing runs, the plan compares the two listings, and the LLM stage decides the run, with the floor of the revision of 2026-12-22.
- **A committed `node_modules` path stays a full-run input**, also under `patches/`.
- **`.npmrc` stays a full-run input.** It changes the install, but no key holds it.
- **The job summary names the mode of the run.** Its heading was "Merge gate (shadow)" also for a full run in gate mode. Now the heading is "Merge gate (shadow)" only for a shadow run of the shadow config. When the full run gates, the heading is "Merge gate (full run)". The mode line names the config mode.

### Consequences of the patch revision

- A PR that changes a patch and the lockfile gets a gated run. It selects each check whose key holds a changed file. A lockfile change selects most checks, and CI runs only the checks that the author did not store.
- A patch change that also changes many check ids in the PR listing gives a full run.

## Revision 2026-12-02: a change to one prerequisite runs the selector

The CTO approved this on 2026-11-30 ([CTX-1824](https://linear.app/ctxpipe/issue/CTX-1824)). From November 26 to 30, 32 of 165 PR runs of `CI` used 44% of the PR runner hours, about 3.9 runner hours for each run. 12 of them were full runs only because the PR changed `scripts/checks/prerequisites.mjs`, about 45 runner hours. The file was a full-run input: the listing imports it, it runs the checks of every family, and the key of a project check did not hold it. Also, each Vitest and Storybook key held the whole file through the import closure of `run.mjs`. Thus a change to one prerequisite missed the stored passes of all those checks.

- **One module for each prerequisite.** The code of each prerequisite is in `scripts/checks/prerequisites/<name>.mjs`. Their helpers are in `prerequisites/shared.mjs`, which each module imports. `prerequisites.mjs` keeps only the names, the prerequisites that each one needs, and the dispatcher.
- **No code that lists or runs checks imports a module.** The dispatcher starts each module in a process of its own. A resolved `import()` would put each module into the import closure of `run.mjs`, and an unresolved one gives no key. The process writes its result as one JSON line. The line holds each environment variable that the prerequisite set (`DATABASE_URL`, `AUTH_SECRET`, the `PATH` with the zoekt build), and the runner sets them. The process stays until the runner ends, so that a prerequisite can hold a thing until the checks end (the chat sandbox image, [CTX-1723](https://linear.app/ctxpipe/issue/CTX-1723)). A test keeps each source file outside the modules from importing or reading a module.
- **The key of a check holds its own prerequisites.** The listing adds `prerequisites.mjs`, `shared.mjs` and the module of each prerequisite of a check (with its needs) to the `inputs` of the check. The key also holds the import closure of each input, but a selector selects a project check only by an input that the change matches. Thus `shared.mjs` is an input of its own. A stochastic check has no key, so it gets no such input.
- **A module is a runner file.** It runs before the checks of each family that need it, and no code that lists checks imports it. A change to one runs the selector with the floor of a runner change (the tests of the CI scripts and a canary in each runner job), which the LLM stage cannot drop, and no comparison of listings. The selector selects the checks whose key holds the module. A change to `shared.mjs` selects each check that has a prerequisite (fail wide).
- **The Storybook build artifact holds its prerequisite.** The key of the artifact holds the `storybook-build` module and `shared.mjs`, so a change to them builds Storybook again.
- **`prerequisites.mjs` is a definition of checks.** The listing imports it, and the key of each check that has a prerequisite holds it. A change to it runs the selector, the base listing runs, and the LLM stage decides the run, with the floor of the revision of 2026-12-22.
- **These inputs keep the full run.** `families.mjs` and `scripts/ci/vitest-launch.mjs` run checks, and the listing imports them. `toolchain.mjs` is part of each key.

### Consequences of the prerequisite revision

- A replay through `decideMode` of the 7 merged PRs of the sweep gives the selector for 5 of them (10 of 13 runs). The other 2 also changed `families.mjs`, so they stay full. Of the later PRs that changed the file, #1322 gets the selector for its 3 runs, and #1309 stays full for `scripts/ci/vitest-launch.mjs`.
- Each prerequisite costs one Node process start, about 50 ms. A prerequisite process stays until the runner ends.
- `postgres` and `migrations` run in two processes. When `postgres` makes a missing database, `migrations` runs the migrate once more (some seconds, only for a new database).
- A new prerequisite needs a module and an entry in the map. A test keeps the modules and the map equal.
- A data file that a prerequisite module reads (for example `scripts/ci/service-pins.json`) stays a gate input, as before.

## Revision 2026-12-02: a node_modules folder outside the gate folders is a lane input

This revision is [CTX-1924](https://linear.app/ctxpipe/issue/CTX-1924). From November 30 to December 1, the lead sweep found that 9 of 13 full PR runs (37 of 53 full-run runner hours) had committed test fixtures under `packages/scip-tsrs/tests/snapshots/node_modules/` in their gate inputs. The rule made each path with a `node_modules` part a gate input, because Node loads a package from a `node_modules` folder.

Node loads a bare import only from the `node_modules` folder of the folder of the importing file and of each parent folder, by the real path of the file. Thus a `node_modules` folder changes only what the code below its parent folder loads. When that code is not a gate input, a PR can change it directly, and that is a lane input too. The gate code of the base revision runs from `$RUNNER_TEMP`, outside the checkout. The base listing removes each committed `node_modules` path before it installs. The code that a gate step runs from the checkout (the listing of the manifest job, `toolchain.mjs`, the local actions) is in the gate inputs.

- **A `node_modules` path is a gate input only in a gate folder.** A gate folder holds a gate input, or it is a parent of such a folder. The test derives them from the tree, and `gate.mjs` lists them. Today they are the root, `.github` and its workflow and action folders, `scripts`, `scripts/checks`, `scripts/checks/schema`, `scripts/checks/prerequisites`, `scripts/ci`, `patches`, `apps`, `apps/ui`, `apps/ui/.storybook`, `apps/codesearch` and `apps/codesearch/scripts`. A path whose first `node_modules` part is in a gate folder gives the full run, as before.
- **Elsewhere it is a lane input when the base revision has the folder.** The selector selects the checks whose key holds it. The selector widens a lane for an uncovered file only when the file is not code, and a trace records no `node_modules` path. Thus a test keeps each committed package folder outside the gate folders below a `/**` input of a check, and of each check whose file is below its parent folder. A new file in the folder matches the same inputs. The fixtures of scip-tsrs are in the key of the cargo checks (`packages/scip-tsrs/**`).
- **A new package folder gives the full run once.** No key holds it yet, so `decideMode` asks the base revision (`git show HEAD^1:<folder>`) for each package folder of the path, also a folder in another package folder. A path that is no folder there, a link included, is a gate input. After the merge, the test keeps the folder in a key.
- **A test derives the gate folders from the tree.** For each folder of the tracked tree, a `node_modules` path gives the full run exactly when the folder is a gate folder. A new gate input in a new folder fails the test until the rule holds that folder. The test also keeps each gate input free of links on its path, so that its real folders are the same.
- **A link with that name is the same.** A link named `node_modules` that points out of its folder, also to a gate folder or out of the checkout, changes only what the code of its own folder loads. Git writes no file through a link, so a PR cannot add a file below it. A link on the path of a gate input changes the path of that gate input, which gives the full run.

### Consequences of the node_modules revision

- A replay through `decideMode` of the CI runs of the two scip-tsrs PRs gives the selector for the 4 runs of #1263, where the fixtures were the only reason. The 5 runs of #1258 stay full: that PR made the fixture folder, and it also changed `ci.yaml` outside the steps of check jobs, and `families.mjs`.
- The test finds the checks that can load a package folder by their file: each check whose file is below the parent folder of the package folder. A check elsewhere that imports code from below that parent folder is not found. Today the only committed package folder holds test fixtures that no code imports.
- The CI runners are Linux, where the file system is case-sensitive. A folder named `Node_Modules` is no `node_modules` folder there.

## Revision 2026-12-12: a failed LLM stage fails the gate, and the gate takes the answer of the author's host

This revision is [CTX-2100](https://linear.app/ctxpipe/issue/CTX-2100). On 5 PRs of December 2026, the author's `factory check` and the LLM job of the gate kept different checks in 5 of 5, with the same prompt version and the same candidates. CI then ran the 14 checks that the host had dropped (13 % of the CI minutes of those runs). Two model calls on one prompt can give two answers. The CTO (2026-12-12): "that's wrong, we should be running the LLM in CI as well", and about the silent fallback: "that sounds like quite failure, can we make it loud one instead. Not having the model key is a failure". About fork PRs: "Fail it when it's our own PR, but fallback when it's from fork", and later "that's fine, I don't really care about forks".

- **One answer for each prompt.** The pinned factory release reads the answer that an agent host stored for the same prompt in the result store before it calls the model, and an agent host stores its answer there (factory ADR-003). This applies only when `acceptAgentResults` of the base revision is true, as for an `agent` pass; else the LLM job gives `--no-stored-answers`, and the release asks the model. The LLM job holds the read-only role of the result store for this, through the `workbench` subject of the repository.
- **A failed LLM stage fails the gate.** A failed LLM job, an invalid LLM record or a provider fallback keeps the selection of the select job, so that its checks run, and the gated verdict fails with the cause (`llmFailure`). The cause names the missing key or the failed model call. This replaces the fallback rule of the original decision for a same-repo PR whose plan uses the LLM job.
- **A fork PR keeps the full run.** A fork PR gets no OIDC token, so the select job cannot download the selector release from the result store, and `decideMode` gives the full run, as before. The full run runs each check that the static selection would run. The CTO (2026-12-12): "that's fine, I don't really care about forks".

### Consequences of the LLM revision

- A host selection and the gate's selection of the same change agree when their prompts are equal: the same diff, manifest and trace. A change to `main` since the merge base can change the diff of the gate, and then the gate asks the model again.
- An outage of the model provider, or a missing key, fails each same-repo PR whose plan uses the LLM job, until a new run.
- The selection of main's delta is not part of this rule: when it fails, no pass carries, and the checks run.

## Revision 2026-12-22: the LLM stage decides a definition change too

The CTO approved this on 2026-12-22 (part of [CTX-2246](https://linear.app/ctxpipe/issue/CTX-2246)). Checks run on the agent host, and CI only verifies: the target is a hit for each check. A definition change broke that. The host left out the checks that its LLM stage dropped, and the gate ran them all: for PR #1567, 2,674 checks. The rules of the revision of 2026-11-16 above hold the new text. Three rules changed:

- The LLM stage decides such a run. The floor that it cannot drop is each test of the CI scripts, each check whose definition changed, and one check for each job that runs checks of a changed family. That one check is a check with a stored pass when there is one, because its key holds the changed definition. A selected check whose stored pass does not prove the change does not count: it runs. Without a check that counts, it is the check with the fewest seconds, and CI runs it.
- A Vitest test file that the PR adds and lists in another lane gives no full run, when each listing gives one check for it and the lane has a CI job. The base code only puts the new file in its default lane.
- A stored pass of the new definition counts, when the key proves that definition. Before, such a check always ran in CI.

A failed LLM stage now fails the gate of such a run too, as for each other gated run.

### Consequences of this revision

- A fault in a definition that the LLM stage does not foresee, and that no test of the CI scripts and no check of the floor finds, reaches `main`. The full nightly run on `main` finds it (ADR-062).
