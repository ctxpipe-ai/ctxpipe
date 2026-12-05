# GitHub repository settings

The rulesets of `ctxpipe-ai/ctxpipe` are in `rulesets/`, and the branch policies of its environments that hold
secrets for main only are in `environments/`. Do not change them in the GitHub UI. Change the file, then run
`ops/github/apply.sh` as a repository admin. The script creates or updates each ruleset and environment by its name.
An environment's secrets are not in the files: set them in Settings > Environments.

## `main`

- A pull request into `main` must have a passing `Merge gate` check from GitHub Actions (`.github/workflows/ci.yaml`,
  [`scripts/checks/README.md`](../../scripts/checks/README.md)). The job runs on each pull request into `main`, also on
  a fork pull request and on a pull request that changes no code.
- The release pull request (`changeset-release/main`) gets no ci.yaml run: the changesets action opens it with
  `GITHUB_TOKEN`, so GitHub starts no workflow on it. The job `version_pr_gate` of `.github/workflows/deploy.yaml`
  writes its `Merge gate` check ([`scripts/ci/version-pr-gate.mjs`](../../scripts/ci/version-pr-gate.mjs),
  [CTX-1736](https://linear.app/ctxpipe/issue/CTX-1736)).
- A repository admin can bypass the rule, but only when they merge a pull request.

## `claude-plugin`

- The Claude plugin directory reads the plugin from the branch `claude-plugin`. The branch holds only the contents of
  `plugins/ctxpipe`: the directory rejects a repository whose GitHub archive is larger than 50 MiB, and the archive of
  `main` is larger.
- Only a repository admin can create, update or delete the branch, and no push can rewrite its history. No workflow
  token and no agent token can change the published plugin.
- To publish a plugin release, merge it into `main`, then run `ops/github/publish-claude-plugin.sh` as a repository
  admin. The script commits the tree of `plugins/ctxpipe` on `main` to `claude-plugin` as a fast-forward. It does
  nothing when the branch already holds that tree.

## `workbench-main`

Only `main` can deploy to it (a custom branch policy, not "Protected branches only": that setting counts classic branch
protection rules, and `main` is protected by a ruleset). It holds the keys of the jobs that run only from main: the
Linear key of Nightly tickets, and the GitHub App, repositories and model key of the ingestion v2 proof. A workflow on a
pushed branch cannot read them. `workbench` keeps the spend-capped and test-scoped keys that pull request jobs need.
