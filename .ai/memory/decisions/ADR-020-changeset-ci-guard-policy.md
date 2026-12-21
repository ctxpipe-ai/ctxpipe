# ADR-020: Changeset CI guard policy

**Status:** Accepted | **Date:** 2026-05-20 | **Tags:** release, changesets, ci, aws-cdk, changelog

## Context

`@ctxpipe/aws-cdk` pins GHCR service image tags at build time. App changes on `main` publish new container images; self-hosters need a new **npm** release of `@ctxpipe/aws-cdk` to pick up those pins.

We previously enforced a custom CI rule: any PR touching `apps/*` had to include a changeset whose front matter named `@ctxpipe/aws-cdk`. That was correct but brittle (shell `grep`, separate branches for apps vs `packages/*`).

Changesets’ `status` command only fails when **versionable workspace packages** have file changes and **no** changeset files exist since the base branch. It cannot express “if `apps/*` changed, the changeset must list package X.”

## Decision

1. **CI scope:** On each PR (except release-bot PRs), run `pnpm changeset status --since=origin/<base>` after fetching the base branch. Changesets decides which workspace packages are versionable and changed; no custom `git diff` path filter. PRs that only touch non-package paths (e.g. repo-root docs, `.github`) pass; `examples/*` with `ignore`d packages typically pass without a changeset.

2. **Enforcement level:** CI requires **at least one** changeset when any versionable package has changes since the base branch, not a specific package name. With default `privatePackages.version` behavior, changes under `apps/*` mark the corresponding app workspace packages as changed, so `status` fails without a changeset.

3. **Engineer responsibility:** Authors and reviewers ensure the changeset lists the right package(s):
   - **App / deploy-affecting changes** → include `@ctxpipe/aws-cdk`.
   - **Changes under `packages/*`** → include the publishable package that changed.

4. **Release bot PRs:** Continue to skip the guard when the PR author is `github-actions[bot]` (version PRs consume changesets and do not add new ones).

5. **Every PR carries a changeset:** The guard fails only for a versionable package without a changeset. The author and the reviewer apply the wider rule: every PR has one changeset file.
   - A change that an operator does not see or act on gets an **empty** changeset (only the two `---` lines, no text). This covers CI, workflows, scripts, tests, types, telemetry, internal refactors, agent instructions, and docs.
   - An operator-visible change to a publishable package gets a patch or minor for that package (see item 3).

6. **No `privatePackages.version: false`:** Keeping the Changesets default avoids app-only PRs passing `status` with zero changesets.

7. **Each changeset that names a package states its kind** (2026-11-28, [CTX-1750](https://linear.app/ctxpipe/issue/CTX-1750)). The release notes then list the changes in three groups: Features, Improvements, and Bug fixes.
   - The first line of the summary starts with a kind tag: `feature: `, `improvement: `, or `fix: `. Write the tag in lowercase, for example `fix: The sandbox host starts again after a reboot.`
   - Add `!` before the colon to mark a breaking change, for example `improvement!: `. A major bump is also breaking. The release notes put a breaking entry first in its group, with the prefix **Breaking:**.
   - The tag is in the summary because Changesets keeps the summary text as it is. The front matter holds only package names and bump levels. With `pnpm changeset`, type the tag at the start of the summary prompt.
   - In each group, the entries are sorted by the bold area label at the start of their text (for example `**MCP:**`), breaking entries first. Thus the order does not depend on the file order of the runner (2026-12-11, [CTX-1747](https://linear.app/ctxpipe/issue/CTX-1747)).
   - The tag `release: ` marks the announcement of a release, for example the highlights of a major version. Its text opens the version section, before the groups, with no heading, no commit and no **Breaking:** prefix (2026-12-11, [CTX-1747](https://linear.app/ctxpipe/issue/CTX-1747)).
   - An empty changeset (item 5) has no kind.
   - The changeset guard runs [`scripts/release/check-changeset-kinds.mjs`](../../scripts/release/check-changeset-kinds.mjs) on each changeset that the PR adds or changes. It fails for a changeset that names a package and has no kind.
   - The default changelog of Changesets writes each entry with its tag under the heading of its bump. Thus `pnpm ci:version` runs `changeset version` and then the regroup step [`scripts/release/changelog.mjs`](../../scripts/release/changelog.mjs). That step reads the tag and the bump heading of each entry, and writes the newest version of each package CHANGELOG in the three groups, with no tags. An entry with no kind goes to "Other changes", so that it does not stop a release.
   - The snapshot release (`ci:prerelease`) does not regroup. Its CHANGELOG is not committed, and the npm packages do not hold CHANGELOG.md (`files` in `package.json`).

## Consequences

- Simpler [changeset-guard workflow](../../.github/workflows/changeset-guard.yaml) and easier maintenance.
- **Risk accepted:** A changeset for the wrong package (or an empty changeset on an operator-visible change) can pass CI; release review must catch missing `@ctxpipe/aws-cdk` on app-only work.
- [`.changeset/README.md`](../../.changeset/README.md) documents author expectations.
- A changeset kind is a decision of the author. The guard checks only that a kind is present. The reviewer checks that the kind is correct.

## Alternatives Considered

- **Custom grep for `@ctxpipe/aws-cdk` on app changes** — Rejected for maintenance cost; strict coupling is not encoded in Changesets config.
- **`privatePackages.version: false` + always run `status`** — Rejected; app-only PRs would pass without any changeset.
- **Changeset bot only** — Rejected as sole gate; team wanted a hard CI failure on `main` PRs.
- **Kind in the front matter** (item 7) — Rejected. Changesets reads each front matter line as a package and a bump level, and it fails on another key.
- **A custom changelog function** (item 7) — Rejected. Changesets calls it for one entry at a time under the fixed bump headings, so a regroup step is necessary anyway. A second format for the kind gives no value.
- **Kind from the bump level** (item 7) — Rejected. A patch can be a feature or a fix, so the bump level does not give the kind.

## Notes

- Example package `@ctxpipe/aws-cdk-self-host` remains in `.changeset/config.json` `ignore`.
