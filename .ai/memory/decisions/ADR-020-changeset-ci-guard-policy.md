# ADR-020: Changeset CI guard policy

**Status:** Accepted | **Date:** 2026-05-20 | **Tags:** release, changesets, ci, aws-cdk, changelog, release-notes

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
   - After the tag of a group, the text starts with its area in bold, for example `fix: **MCP:** The tool works again.` (2026-12-21, [CTX-2220](https://linear.app/ctxpipe/issue/CTX-2220)). Write one or two sentences that an operator or a user can act on. A change that only touches tests, CI or internal structure, or that fixes a feature that no published version has, gets an empty changeset (item 5).
   - The changeset guard runs [`scripts/release/check-changeset-kinds.mjs`](../../scripts/release/check-changeset-kinds.mjs) on each changeset that the PR adds or changes. It fails for a changeset that names a package and has no kind, and for a changeset of a group with no bold area label. The Standards critic checks the rest of the item: the sentences, and when the changeset must be empty.
   - The default changelog of Changesets writes each entry with its tag under the heading of its bump. Thus `pnpm ci:version` runs `changeset version` and then the regroup step [`scripts/release/changelog.mjs`](../../scripts/release/changelog.mjs). That step reads the tag and the bump heading of each entry, and writes the newest version of each package CHANGELOG in the three groups, with no tags. An entry with no kind goes to "Other changes", so that it does not stop a release.
   - The snapshot release (`ci:prerelease`) does not regroup. Its CHANGELOG is not committed, and the npm packages do not hold CHANGELOG.md (`files` in `package.json`).

8. **The version PR is the one place to edit the release notes** (2026-12-21, [CTX-2220](https://linear.app/ctxpipe/issue/CTX-2220)). A merge to `main` adds its changes to the notes and keeps the edits. There is no freeze.
   - On each push to `main`, `changesets/action` resets the release branch to `main` and writes the notes again from the changesets. Thus `pnpm ci:version` runs [`scripts/release/carry-edits.mjs`](../../scripts/release/carry-edits.mjs) last, in the same Release job.
   - For each `packages/*/CHANGELOG.md`, the script merges three texts with `git merge-file`: the notes that `changeset version` and the regroup step write on the `main` commit that the version PR was made from (the base, in a temporary worktree), the notes on the head of the version PR (the edits), and the notes of this run (the new notes).
   - With no edit, the edits are the base, and the notes stay as this run wrote them. An edit or a deletion in the version PR stays, and a new changeset adds its entry.
   - In a conflict, the edit wins. From the new notes, the script keeps only what they add next to the edit: an entry with a commit that the base does not show (a new changeset), and a heading that the base does not have. Each addition goes after the entry that is before it in the new notes. The commit at the start of an entry is the commit that added its changeset; a later change of the changeset keeps it. Thus an edit wins over a later change of its changeset on `main`, also for the announcement. The heading of the new version comes from the new notes.
   - The script changes no changeset, so the packages and the bumps of the release stay as the changesets give them. It adds no marker to the notes.
   - Only the unreleased version of the version PR counts: the published versions come from the new notes. A package that the base render or this run does not bump keeps its notes from `main`, and the version PR must show the version of the base render.
   - The base runs the release scripts of its commit. So the script keeps no edit when the base is not in the first-parent history of `main` (each such commit is a reviewed merge): a branch commit that a merge kept could hold code that nobody reviewed.
   - When `main` has the head of the version PR (the release is published), when no version PR is open, when the version PR has no history in common with `main`, or when its base does not render, the script changes nothing. A writer of the version PR thus cannot stop the release. A Git error stops the script, and thus the release, so that the job does not push notes with no edits.
   - The version PR gate stays as it is. An edit adds a commit to the version PR, so its gate fails until the Release job writes the version PR again, with the edit: on the next merge to `main`, or on a rerun of the Release job of the newest push to `main`.
   - Any writer of the repository can push to the version PR, as before. The merged notes show in the version PR, and the CTO reads them before the merge of the version PR.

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
- **A freeze of the version PR** (item 8) — Rejected. Each merge must still go into the open release.
- **Write the edits into the changesets before `changeset version`** (item 8) — Rejected. A deletion then removes a package from its changeset, which can lower the bump of the release. One changeset can name two packages, so an edit in the notes of one package then changes the notes of the other.
- **A hidden marker for each entry** (item 8) — Rejected. The lesson "Never use HTML comments as markers or a machine protocol" forbids it. The three-way merge needs no marker.

## Notes

- Example package `@ctxpipe/aws-cdk-self-host` remains in `.changeset/config.json` `ignore`.
