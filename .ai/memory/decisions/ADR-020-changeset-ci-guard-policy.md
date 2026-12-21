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
   - An empty changeset (item 5) has no kind.
   - After the tag of a group, the text starts with its area in bold, for example `fix: **MCP:** The tool works again.` (2026-12-21, [CTX-2220](https://linear.app/ctxpipe/issue/CTX-2220)). Write one or two sentences that an operator or a user can act on. A change that only touches tests, CI or internal structure, or that fixes a feature that no published version has, gets an empty changeset (item 5).
   - The changeset guard runs [`scripts/release/check-changeset-kinds.mjs`](../../scripts/release/check-changeset-kinds.mjs) on each changeset that the PR adds or changes. It fails for a changeset that names a package and has no kind, and for a changeset of a group with no bold area label. The Standards critic checks the rest of the item: the sentences, and when the changeset must be empty.
   - The default changelog of Changesets writes each entry with its tag under the heading of its bump. Thus `pnpm ci:version` runs `changeset version` and then the regroup step [`scripts/release/changelog.mjs`](../../scripts/release/changelog.mjs). That step reads the tag and the bump heading of each entry, and writes the newest version of each package CHANGELOG in the three groups, with no tags. An entry with no kind goes to "Other changes", so that it does not stop a release.
   - The snapshot release (`ci:prerelease`) does not regroup. Its CHANGELOG is not committed, and the npm packages do not hold CHANGELOG.md (`files` in `package.json`).

8. **The version PR is the one place to edit the release notes** (2026-12-21, [CTX-2220](https://linear.app/ctxpipe/issue/CTX-2220)). A merge to `main` adds its changes to the notes and keeps the edits. There is no freeze.
   - Each entry has the hidden marker `<!-- cs:<name> -->` of its changeset at the end of its first line. The changelog of Changesets ([`scripts/release/changelog-marker.mjs`](../../scripts/release/changelog-marker.mjs), named in `.changeset/config.json`) is the default changelog with this marker. The marker is the form that the CTO chose for this flow in CTX-2220.
   - On each push to `main`, `changesets/action` resets the release branch to `main` and writes the notes again from the changesets. Thus `pnpm ci:version` runs [`scripts/release/carry-edits.mjs`](../../scripts/release/carry-edits.mjs) after `changeset version` and before the regroup step, in the same Release job.
   - The script reads the unreleased version of each `packages/*/CHANGELOG.md` in the notes of the version PR. When an entry differs from its changeset in the `main` commit of the version PR, the script writes the edited text, with the kind tag of the changeset. When such an entry is not in the notes, the script removes it. A new changeset gives a new entry.
   - The script changes only the notes, for one package at a time. The changesets stay as they are, so an edit or a deletion does not change the packages or the bumps of the release, and an edit in the notes of one package does not change the notes of another.
   - When an edit in the version PR and a later change of the same changeset on `main` differ, the edit wins. A change on `main` of a changeset with no edit shows in the notes.
   - Only the edits of a release editor stay. The step "Find the edits of the version PR" of the Release job reads the pushes to the branch through the GitHub API. It starts at the newest push of the changesets action. That push must be the signed commit of the action, on a commit of `main` that is not released yet. The artifact of a Release run of `deploy.yaml` on `main` must record it (step "Record the commit of the version PR"): another workflow can push a signed commit as `github-actions[bot]` too, but it cannot add an artifact to such a run. Each later push must add commits with no merge on the push before it, and its pusher must be a user with the admin or maintain role. The pusher comes from the activity of the branch, not from the commit, so a commit cannot give itself another author. The head of the newest such push is the notes of the version PR (`refs/version-pr/notes`), and the job summary lists the kept pushes. Another push, for example of an agent with a bot token, and each push after it, is not kept. A Git or API error, or an activity that does not show the branch head yet, stops the job, so that it does not push notes with no edits.
   - A changeset summary cannot hold a marker: the changeset guard refuses it, and the script reads only a marker at the end of a line.
   - Notes from before the markers come from a `main` commit whose changelog in `.changeset/config.json` is not the changelog with the marker. For those notes, the script keeps each entry.
   - The version PR gate stays as it is. An edit adds a commit to the version PR, so its gate fails until the Release job writes the version PR again, with the edit: on the next merge to `main`, or on a rerun of the Release job of the newest push to `main`.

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
- **Find the changeset of each entry by its text** (item 8) — Rejected. Changesets gives the id of the changeset to the changelog, so the changelog module writes the marker with no search. Two changesets with the same text cannot then swap their markers.
- **Trust the author of each commit** (item 8) — Rejected. A commit through the GitHub API can name any author and is still signed, so the step trusts the pusher of each push.

## Notes

- Example package `@ctxpipe/aws-cdk-self-host` remains in `.changeset/config.json` `ignore`.
