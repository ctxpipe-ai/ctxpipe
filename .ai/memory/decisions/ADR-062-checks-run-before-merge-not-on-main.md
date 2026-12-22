# ADR-062: Checks run before the merge, not on a push to main

**Status:** Accepted (revised 2026-11-10: a thin nightly run; an incremental trace and a sampled audit; revised 2026-11-29: a host-only keyed check has no audit; revised 2026-12-01: the deploy workflow writes the Merge gate of the release pull request; revised 2026-12-22: an image build has a key) | **Date:** 2026-11-09 | **Tags:** ci, testing, factory

## Context

A pull request gets its proof in three places: on the agent host with `factory check`, in CI on the branch (the merge gate), and on `main`. Each extra run on `main` costs runner time and money and finds nothing that the merge gate did not prove. A review finding on [CTX-1191](https://linear.app/ctxpipe/issue/CTX-1191) (the screenshot lane) asked for a screenshot run on each push to `main`. The product owner decided that this is not a risk to accept. It is the design, and this ADR records it.

## Decision

- **The agent host proves the change.** Before each push, the agent runs `factory check`. It runs the checks that the change can break and the review critics, and it stores the passes and the verdicts.
- **CI on the branch reuses the proof.** The merge gate (`.github/workflows/ci.yaml`, [`scripts/checks/README.md`](../../../scripts/checks/README.md), Merge gate) runs only the selected checks that have no stored pass, and the critics gate makes no model call. A fork pull request and a run by hand get the full run.
- **A push to `main` runs no check.** No workflow runs a test, a lint, a typecheck, a build check, a screenshot or a critic of the product code on a push to `main`. A push to `main` does only this work:
  - `deploy.yaml` publishes: the release pull request and its `Merge gate` (the revision 2026-12-01 below), the npm packages and the deploy (also the cost-telemetry image of `ops/observability`, whose tests and typecheck are checks of the merge gate on a pull request).
  - The Layer cache jobs of `ci.yaml` write the Docker layer cache that the branch builds read. Only `main` writes that cache, because all branches share one tag.
  - The workflow `main-caches.yaml` saves the pnpm store and the file converter in the GitHub cache for the pull request jobs. It runs only on a push that changes `pnpm-lock.yaml`, `.node-version` or the converter ([ADR-065](ADR-065-light-ci-jobs-on-github-hosted-runners.md)).
- **A thin nightly run of `main` audits the proof.** It starts only when `main` has a commit since the last successful nightly run. Then the jobs whose `if:` in `ci.yaml` names `schedule` run, and each flake and each failure makes a Linear ticket (the revision below gives the details). Project check times runs each typecheck, lint and policy check that has a cache key (it skips a check with `cacheable: false`, such as `policy:adr`). In a full nightly run (a run by hand, or each 7 days), the test, Storybook plays and screenshots, codesearch, upgrade and build jobs run every check. An incremental run runs only the checks of its plan (the second revision below). The nightly run records the trace of `main` for `factory check` and writes the `ci` class of the result store. It finds a fault that two pull requests make together, a false pass in a stored result, and a flaky check. A new check, such as the screenshot lane, joins this nightly run. It does not get a job on push.

### Revision 2026-11-10: a thin nightly run

The product owner decided this on 2026-11-10 ([CTX-1245](https://linear.app/ctxpipe/issue/CTX-1245)). The full nightly run repeated work that the agent passes already cover, and nobody acted on its failures. The nightly run is there to trust the result store (the audit of the stored passes) and to record a fresh trace. It is not there to fill the cache. Thus the nightly run keeps only what it alone gives, and each of its signals makes work:

- **An unchanged `main` skips the run.** The first job (Nightly change) compares the commit of the run with the commit of the last successful scheduled run. When they are the same, no other job runs.
- **No second screenshot capture.** The Screenshot determinism job and its quarantine pull request job are removed. The flake signal comes from the contradiction rule: a screenshot or play check that fails and then passes in its rerun is a flake.
- **A flake makes a fix ticket.** For each flaky story, the job Nightly tickets opens one Linear ticket (state Todo, label `ready-for-agent`, parent [CTX-1178](https://linear.app/ctxpipe/issue/CTX-1178)) with the check ids, the run link and the link to the diff images. When the story already has an open ticket, the job adds a comment, and this second flake puts the story on the unstable list (`scripts/ci/visual-unstable-stories.json`) with that ticket and the date. The list change is a draft pull request (job Unstable screenshots). An entry older than 7 days fails the CI command regression tests.
- **A failed nightly run makes a ticket.** When a job of the nightly run fails, the job Nightly tickets opens one Linear ticket in Triage with the failed jobs and the run link.
- **The MCP evals have no schedule.** They ran on a pull request with the `mcp-evals` label, or by hand. [CTX-1663](https://linear.app/ctxpipe/issue/CTX-1663) removed them on 2026-11-25.
- The Linear key is the `LINEAR_API_KEY` secret of the `workbench-main` environment. Without it, the job Nightly tickets gives an error annotation and fails. Only `main` reaches `workbench-main` (CTX-1540, 2026-11-23): an issue that a branch creates could start an agent. Still use a restricted key: the team CTX only, with permission to read, create issues and create comments.

### Revision 2026-11-10: an incremental trace and a sampled audit

The product owner decided this on 2026-11-10 ([CTX-1246](https://linear.app/ctxpipe/issue/CTX-1246)). The nightly run does not run every check of `main`:

- **Incremental trace.** The job Nightly plan (`factory nightly plan`) traces again only the checks with a changed input of their cache key since the previous trace of `main`. The trace of `main` is the previous trace plus these records (`factory trace combine`). A full trace runs on a run by hand and at least once each 7 days.
- **Sampled audit.** The run also runs a random sample of the checks whose key has only agent passes (at least 20, and 10%), with the seed in the plan and the job summary. The Results writer audits it with the same quarantine rules, and fails when a sampled check was not audited or the plan is missing.
- **Only keyed checks.** A check with `cacheable: false` or a stochastic check has no key; an incremental nightly run does not run it, and the selection picks it by its static layers. Thus an incremental run builds no image; a full run (by hand, or each 7 days) builds every image.
- The `ci` class stores only what the nightly run ran.

### Revision 2026-11-16: a pull request job outside the gate states its reason

The product owner decided this on 2026-11-16. A workflow (PR #679) built the preview images on each push of each pull request, outside the merge gate, for about $7 a day. No rule stopped it. Thus [`scripts/ci/check-ci-jobs.mjs`](../../../scripts/ci/check-ci-jobs.mjs), a cacheable check that the Merge gate job also runs on each pull request ([`scripts/checks/README.md`](../../../scripts/checks/README.md), Jobs outside the merge gate), enforces these rules:

- A job that starts on a pull request runs only when the plan selects it, or it has a stated reason (`# outside-gate:`). A job in the gate runs its checks through the manifest, or states why not (`# outside-manifest:`).
- Each CI script check has a cache key: no computed `import()` in its closure. A check without a cache, and a check that is not portable, states its reason.

The owner chose plain rules and no cost projection: the critics and a person judge the cost of a stated reason.

### Revision 2026-11-29: a host-only keyed check has no audit

The CTO decided this on 2026-11-29 ([CTX-1746](https://linear.app/ctxpipe/issue/CTX-1746)). The release test of `@ctxpipe/aws-cdk` (`build:selfhost-release:packages/aws-cdk/CHANGELOG.md`) deploys to an AWS account and costs AWS and model money. It has a key, but only an agent host with the values of the test account runs it ([`scripts/checks/README.md`](../../../scripts/checks/README.md)). Thus:

- No job of PR CI and no nightly run runs it, and the sampled audit leaves it out. The merge gate trusts the stored agent pass of its key. Since the revision 2026-12-01 below, no merge gate reads that pass: the release test is a step of the release.
- The [factory-check skill](../../../.agents/skills/factory-check/SKILL.md) tells the agent to verify the report of the run before the push. The CTO's words: "we can trust the agent that it doesnt store false pass". The factory risk register holds the risk (R-fd0e5672).
- A new check of this kind (keyed, `selectBy` with `ownInputs`, run only on a host) follows the same rule, and names its host values in its README.

### Revision 2026-12-01: the deploy workflow writes the Merge gate of the release pull request

The CTO decided this on 2026-12-01 ([CTX-1736](https://linear.app/ctxpipe/issue/CTX-1736)): "Do not overcomplicate this. This should be simple set of checks". The changesets action pushes the release pull request with `GITHUB_TOKEN`, so GitHub starts no workflow on it, and it got no `Merge gate` check. Thus:

- After Release, the job `version_pr_gate` of `deploy.yaml` writes the `Merge gate` check run of the release pull request ([`scripts/ci/version-pr-gate.mjs`](../../../scripts/ci/version-pr-gate.mjs)). It runs no check of the product code. It checks only that the diff only releases versions and that the release notes of `@ctxpipe/aws-cdk` have the new section.
- The release test (the revision above) is a step of the release, not of this gate: the agent of the release runs it on the release canary before it merges the release pull request.
- The release pull request gets no critics. Its release notes get their review in the pull request that writes the changeset.

### Revision 2026-12-22: an image build has a key

The CTO on 2026-12-22 ([CTX-2246](https://linear.app/ctxpipe/issue/CTX-2246)): "the CI role is solely to verify this has happened and should be 100% cache hit". Each base image has a digest now, so an image check has a cache key with each file that its Dockerfile copies, and the pass of an agent host counts in CI. An incremental nightly run still builds no image: the Production build job writes no result record, so the Nightly plan job leaves its lanes out.

## Consequences

- A fault that only the combination of two merged pull requests causes stays on `main` until the next nightly run, at most one day. The nightly run reports it in a Triage ticket, and the fix is a new pull request.
- On a day with no merge to `main`, no nightly run gives a new trace or a new audit. Nothing changed, so there is nothing new to prove.
- The nightly run proves a stored agent pass only for the checks of its sample: a false pass has about a 10% chance of an audit each night while its key is the key of `main`.
- Do not add a job or a trigger on push to `main` for a check. Dispute a review finding that asks for one, and cite this ADR.
- The nightly run does not run Migrations, the Storybook required job or an uncacheable lint or policy check. A fault that two merged pull requests make together in those checks shows only in the next pull request that selects them.
