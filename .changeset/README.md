# Changesets

Every PR carries a changeset. Run `pnpm changeset` (or `pnpm changeset add --empty`).

## What to include in a changeset

CI runs `changeset status` on pull requests and fails when a versionable workspace package changed without a changeset. It does **not** check which package names appear in the changeset — that is up to reviewers and authors.

| You changed | Usually include in the changeset |
|-------------|----------------------------------|
| App code or Docker/deploy behavior (`apps/*`) | `@ctxpipe/aws-cdk` (patch or minor) so self-hosters get a new npm release with updated service image pins |
| Publishable package code (`packages/*`) | The package you changed (`ctxpipe` CLI or `@ctxpipe/aws-cdk`) |
| Both | One changeset can list multiple packages |

A private runnable example (for example `@ctxpipe/aws-cdk-self-host`) is in `ignore` of `config.json`, so a release PR does not change its version.

Use an **empty** changeset (only the two `---` lines, no text) for a change that an operator does not see or act on: CI, workflows, scripts, tests, types, telemetry, internal refactors, agent instructions, and docs. Do not use an empty changeset for an operator-visible change.

App packages (`@ctxpipe/backend`, `@ctxpipe/ui`, etc.) may appear in the changeset picker — **do not select them**. Apps are not published to npm; for app-only work, include only **`@ctxpipe/aws-cdk`** in the changeset.

## Kind

A changeset that names a package starts its summary with a kind tag. The release notes list the changes in three groups by kind. The text of a `release: ` changeset opens the version section, before the groups. In each group, the entries are sorted by the bold area label at the start of their text, for example `**MCP:**`.

| Tag | Use it for |
|-----|------------|
| `feature: ` | A new capability: a new connector, prop, page, tool, or command |
| `improvement: ` | A change that makes an existing capability better: speed, quality, text, layout, or a dependency update |
| `fix: ` | A correction of a defect: something that failed or gave a wrong result |
| `release: ` | The announcement of a release, for example the highlights of a major version. Its text opens the version section, before the groups, with no heading and no commit. It takes no `!` |

After a `feature`, `improvement` or `fix` tag, start the text with the area in bold, for example `**MCP:**`, `**AWS CDK:**` or `**CLI:**`. Write one or two sentences that an operator or a user can act on; a breaking change may add its upgrade steps after them. A change that only touches tests, CI or internal structure, or that fixes a feature that no published version has, gets an empty changeset.

Add `!` before the colon for a breaking change, for example `fix!: `. A breaking change needs an action from the operator or the user. A major bump is also breaking. With `pnpm changeset`, type the tag at the start of the summary prompt. An empty changeset has no kind. The changeset guard fails for a changeset that names a package and has no kind, or has no bold area label after the tag ([ADR-020](../.ai/memory/decisions/ADR-020-changeset-ci-guard-policy.md), item 7).

Example:

```md
---
"@ctxpipe/aws-cdk": patch
---

fix: **AWS CDK:** The knowledge store host starts again after a reboot.
```

## Release flow

1. Merge a PR that includes one or more `.changeset/*.md` files.
2. The [Deploy workflow](../.github/workflows/deploy.yaml) runs `changesets/action`, which opens or updates a **chore(release): version packages** PR (version bumps + changelog updates).
3. The changesets action pushes that PR with `GITHUB_TOKEN`, so no CI starts on it, and it gets no critics. The job `version_pr_gate` of the same run writes its `Merge gate` check ([`scripts/ci/version-pr-gate.mjs`](../scripts/ci/version-pr-gate.mjs), [CTX-1736](https://linear.app/ctxpipe/issue/CTX-1736)). The check passes when the diff only releases versions and the release notes of `@ctxpipe/aws-cdk` have the new section.
4. Before the merge, the agent of the release ([CTX-1747](https://linear.app/ctxpipe/issue/CTX-1747)) runs the release test on the release canary ([example app README](../examples/aws-cdk-self-host/README.md), "Release test"). This is a step of the release, not a check of the merge gate.
5. Merge that version PR; the same workflow then publishes changed publishable packages to npm.

## Edit the release notes

Edit the release notes in the version PR: change the text of an entry of the new version in a `CHANGELOG.md`, or delete an entry. An edit of a published version does not stay.

When the Release job writes the version PR again, it keeps your edits ([`scripts/release/carry-edits.mjs`](../scripts/release/carry-edits.mjs), [ADR-020](../.ai/memory/decisions/ADR-020-changeset-ci-guard-policy.md), item 8). It merges your notes with the new notes, as `git merge-file` does. The new changes come in as new entries, and a deleted entry stays deleted. When your edit and a later change of the same changeset on `main` differ, your edit wins. Keep the commit at the start of each entry (`- abc1234: …`): it tells a changed entry from a new one.

Your edit adds a commit to the version PR, so its `Merge gate` fails until the Release job writes the version PR again. This occurs on the next merge to `main`. To do it with no merge, rerun the Release job of the newest Deploy run of `main`. For a new entry, merge a new changeset to `main`.

## Snapshot prerelease

Each push to `main` that adds a changeset of `@ctxpipe/aws-cdk` publishes a snapshot to the npm dist-tag `canary` (Deploy workflow, jobs `canary_plan` and `prerelease`). The plan compares the pending changesets with the commit that the current `canary` pins, so a manual dispatch to `canary` changes what the next push compares with.

To publish a snapshot by hand, **without** cutting a stable release or consuming changesets on `main`:

1. Open **Actions → Deploy → Run workflow** in GitHub.
2. Choose the git ref (default `main`) and an npm dist-tag (`next`, `canary`, or `beta`). The workflow stamps `@ctxpipe/aws-cdk` with the checked-out git SHA as the service image tag.
3. For PR snapshots, make sure the PR image build has completed for that SHA; PR images are also published under the raw git SHA tag.

Only packages listed in pending changesets are published as snapshots under that dist-tag (for example `npm i @ctxpipe/aws-cdk@next`). Packages without a pending changeset are skipped. The stable release flow is unchanged.

See [ADR-020](../.ai/memory/decisions/ADR-020-changeset-ci-guard-policy.md) for the CI policy rationale.
