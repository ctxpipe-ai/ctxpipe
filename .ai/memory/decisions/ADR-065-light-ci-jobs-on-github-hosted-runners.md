# ADR-065: All CI jobs run on free GitHub-hosted runners (since 2026-12-11; before, the light jobs, the test shards, the screenshots, the Storybook plays and the light deploy jobs did, and the other Docker jobs stayed on Blacksmith)

**Status:** Accepted (amended: the Terraform jobs and the job that started PR Deploy are gone with the Railway deploy, [CTX-1220](https://linear.app/ctxpipe/issue/CTX-1220); revised 2026-11-22: the test shards, the screenshots, the Storybook plays and the light deploy jobs move, and short Blacksmith jobs use 2 vCPU, [CTX-1505](https://linear.app/ctxpipe/issue/CTX-1505); amended 2026-12-06: the GitHub-hosted label is `ubuntu-26.04-arm`, [CTX-1959](https://linear.app/ctxpipe/issue/CTX-1959); revised 2026-12-11: every job moves to a GitHub-hosted runner, [CTX-2069](https://linear.app/ctxpipe/issue/CTX-2069); amended 2026-12-11: the deploy image builds use a layer cache in the GitHub Actions cache, [CTX-2080](https://linear.app/ctxpipe/issue/CTX-2080)) | **Date:** 2026-11-14 | **Tags:** ci, cost, factory

## Context

All CI jobs ran on Blacksmith arm64 runners, and Blacksmith bills each job by the minute. The repository is public. GitHub gives its standard hosted runners free and without a minute limit to a public repository. This includes `ubuntu-24.04-arm` (4 vCPU, 16 GB RAM, 14 GB SSD). The organization plan (Team) permits 60 concurrent jobs on GitHub-hosted runners. The GitHub Actions cache has 10 GB for each repository.

An evaluation on a closed draft pull request (3 attempts of each job) gave these medians, GitHub arm against Blacksmith 4 vCPU: queue 4 s against 6 s, the lint job 241 s against 262 s, the Storybook build 119 s against 128 s, and a backend test shard 565 s against 511 s. Docker and service containers start more slowly on the GitHub runner.

The cache key of a check holds the toolchain record ([`scripts/checks/toolchain.mjs`](../../../scripts/checks/toolchain.mjs)). The Merge gate manifest job writes one record for all lanes. The record holds the major and minor version of git. On 2026-11-14, the Blacksmith image had git 2.55 and the GitHub image had git 2.56. Each image changes its git when its owner updates the image. The git lanes are `backend`, `contracts`, `upgrade` and `cli`.

## Decision

- **Light jobs run on `ubuntu-24.04-arm` (GitHub-hosted).** In `.github/workflows/ci.yaml`: Lint and format, Typecheck, UI, CLI and CDK tests, Runnable packages and examples, Storybook build, and the merge gate jobs (manifest, selection, critics, LLM selection, plan, Merge gate). These jobs use no Docker build and no service container. Node, pnpm and Bun come from pinned setup actions. ast-grep is a root devDependency, which the lockfile pins with its hash. zoekt is built from `scripts/zoekt` (`go.mod` and `go.sum`) with the Go of `.go-version`, which setup-go installs (since 2026-12-06, [CTX-1959](https://linear.app/ctxpipe/issue/CTX-1959): the weekly dependency batch reads that file). Thus these values are the same on both runners.
- **Heavy jobs and Docker jobs stay on Blacksmith.** The production and image builds (also the deploy image builds), the layer cache, codesearch, the sandbox jobs, migrations, the upgrade job and the nightly jobs. The revision of 2026-11-22 (below) moves the test shards, the job Tests, the screenshots, the Storybook plays and the light deploy jobs.
- **One pinned git for the record and the git lanes.** The action [`.github/actions/git`](../../../.github/actions/git/action.yaml) puts git 2.55.1 first on PATH. It builds git from the release tarball, which the SHA-256 checks, and the cache keeps the build. The Merge gate manifest job, the test shards, the UI, CLI and CDK tests and the upgrade job use it. Thus the record names the git that ran each check on both runner types, and an image update does not change a key. The version is the minor version of the nightly run before the move, so the stored passes stay valid. An agent host needs a git with the same major and minor version.
- **Merge gate plan and Merge gate move together.** They share the `merge-gate-pr-*` cache, and the GitHub cache is a different store from the Blacksmith cache.
- **Caches on `main` for the pull request jobs.** A pull request run can restore a cache of `main`, but not a cache of another pull request. A push to `main` runs no install job (ADR-062), so no other job saves the pnpm store on `main`. Then the first jobs of a pull request after a lockfile change miss the store: `pnpm install` takes 20 s to 27 s, against about 7 s with the store. The workflow `main-caches.yaml` runs on a push to `main` that changes `pnpm-lock.yaml`, `.node-version` or `apps/backend/converter/` (a `paths` filter, which compares the push before and after). Its job GitHub-hosted cache (`ubuntu-24.04-arm`) saves the pnpm store in the GitHub cache, and it restores or builds the file converter (see the revision below). Its job Blacksmith cache (`blacksmith-2vcpu-ubuntu-2404-arm`) saves the pnpm store in the Blacksmith cache. Each uses the key of the pull request jobs (setup-node keys the store by the OS, the architecture and the lockfile, not by the Node version). A later push does not cancel the workflow. When a nightly job of `ci.yaml` misses the store, it also saves it. The pinned git and zoekt have fixed keys, and the nightly run on `main` saves them (Merge gate manifest, and UI, CLI and CDK tests).
- **Policy.** Each GitHub-hosted `runs-on` has a `# github-hosted: <reason>` comment ([`scripts/ci/check-runners.mjs`](../../../scripts/ci/check-runners.mjs)). [`scripts/tests/ci-runners.test.mjs`](../../../scripts/tests/ci-runners.test.mjs) checks that a GitHub-hosted job has no Docker in its steps (except the jobs of its list, see the revision below) and uses no Blacksmith action, that the manifest job and the git lanes use the pinned git, and that the cache jobs use the keys of the pull request jobs.

## Consequences

- The Blacksmith cost of each pull request run goes down by the minutes of the moved jobs. The moved jobs are free.
- The first run of the pinned git on a runner type builds git (about 2 minutes). After that, the cache gives it in seconds.
- A pull request run uses at most about 15 GitHub-hosted jobs at a time (about 30 after the revision below). The limit is 60 concurrent jobs for the organization. When the queue time increases, move the merge gate jobs back first.
- To revert, set each moved `runs-on` back to `blacksmith-2vcpu-ubuntu-2404-arm` or `blacksmith-4vcpu-ubuntu-2404-arm` and remove its comment. The steps stay the same. Then remove the job GitHub-hosted cache of `main-caches.yaml`, and keep the job Blacksmith cache.
- To change the git version, change the version and the hash in the action. Each key of a git lane then changes once, and the next nightly run stores new passes.
- A push that changes the lockfile runs two more short jobs (they fill a cache and run no check), see [ADR-062](ADR-062-checks-run-before-merge-not-on-main.md).

## Revision 2026-11-22: the test shards and the screenshots move

The CTO decided this in the cost review of 2026-11-22 ([CTX-1505](https://linear.app/ctxpipe/issue/CTX-1505)): "B1, B2, B5: ok do that, and try to keep the speed as close to the blacksmith". From 15 to 21 November, Blacksmith cost about $470 a month, and ctxpipe was about 70% of it. The test shards cost about $148 a month and the screenshots about $39. The light jobs of `deploy.yaml` ($6 to $16 a month) move in the third part below.

### Decision of the revision

- **The test shards and the job Tests run on `ubuntu-24.04-arm`.** The shards use service containers and the chat sandbox image, and a GitHub-hosted runner runs Docker. (FalkorDB was also started here until CTX-1713 removed it.) The job Tests checks the Vitest reports of the shards, which hold absolute paths of the workspace of the shard runner (`/home/runner/work` on GitHub), so it moves with them.
- **The Storybook screenshots run on `ubuntu-24.04-arm`.** The capture runs in the pinned Playwright image (`scripts/ci/visual-container.json`, `linux/arm64`), not on the runner, so the move changes no screenshot. The first runs on GitHub matched each committed baseline.
- **Speed on GitHub.** The time of the tests is the same on both runners: the sum of the file times of the backend and contract shards was 4,417 s on GitHub against 4,613 s on Blacksmith (the same 696 files). The setup of a shard is longer on GitHub. The runner has no image cache and no colocated cache. Before the changes below, a shard spent 138 s to 157 s outside its tests, against 80 s on Blacksmith. This time is the queue, the setup and the teardown, with a cached converter. These changes keep the time of a run:
  - `scripts/ci/test-weights.json` holds the measured time of each backend and contract file of 5 s or more. It held only 18 backend files, so one backend shard got most of the long files (805 s of file time against 350 s in another shard).
  - A full run has 5 backend shards (it had 4), so the database profile of `shard.mjs` has at most 10 shards.
  - The image pulls of the contract tests and the build of the chat sandbox image run in the background while the toolchain installs.
  - The Postgres service checks its health every second while it starts.
  - `main-caches.yaml` builds the file converter in the GitHub cache on each push to `main` that changes it. Before, each pull request run after a converter change built it in each shard (about 200 s).
- **Measured times.** Blacksmith: the pull request runs of 15 to 21 November (medians). GitHub: the full runs of PR #989 with these changes, with a cached converter (see the PR for each run).

  | Time | Blacksmith | GitHub |
  | --- | --- | --- |
  | Full run, first job to Merge gate | 1,086 s (31 runs; 1,322 s in the 8 runs of 21 November) | 915 s, 826 s |
  | Slowest test shard of a full run | 993 s (1,137 s on 21 November) | 837 s, 753 s |
  | A shard outside its tests (queue, setup, teardown) | 80 s | 93 s (backend), 110 s (contracts) |
  | Screenshots shard of a full run | 504 s | 472 s to 525 s |

  A gated run has fewer shards, so the setup of a shard counts more. A gated run with tests took 431 s (median) on Blacksmith. With 13 s to 30 s more for each shard, it takes about 3% to 7% longer on GitHub.
- **GitHub-hosted jobs with Docker.** The test shards and the screenshots (the Playwright container, which `scripts/ci/visual-capture.mjs` starts). The policy test reads only the steps of a job, so it lists the test shards (and the publish job of the deploy, see the third part). Each other GitHub-hosted job has no Docker in its steps, and no GitHub-hosted job uses a Blacksmith action.

### Consequences of the revision

- Blacksmith cost goes down by about $187 a month (the fourth part, below, adds about $28 for the Storybook plays). The remaining Blacksmith jobs of ctxpipe are the production builds, the layer cache, codesearch, migrations, the upgrade job, the nightly jobs and the deploy image builds.
- A full pull request run uses about 30 GitHub-hosted jobs at a time. In the 7 days before the move, at most 11 GitHub-hosted jobs of ctxpipe ran at the same time. With the moved jobs of those days, the peak is 33, and more than 30 ran for 2 minutes in the week. Before the fourth part, the limit of 60 held about two full runs at the same time with the other jobs. The fourth part adds 5 jobs to a full run (see its concurrency note).
- A pull request run on GitHub does not get the image cache of Blacksmith, so it pulls each image again. Docker Hub does not limit the pulls of a GitHub-hosted runner.
- To revert the revision, set each moved `runs-on` back to `blacksmith-4vcpu-ubuntu-2404-arm` (the shards and the screenshots) or `blacksmith-2vcpu-ubuntu-2404-arm` (the job Tests), and remove its comment. The background steps work on both runners.

### Second part of the revision: 2 vCPU for short jobs, a shorter shard limit; the Storybook plays stay

The CTO approved these items of the same cost review on 2026-11-22 (B3, B6 and B9 of [CTX-1505](https://linear.app/ctxpipe/issue/CTX-1505)).

- **The Storybook plays stayed on Blacksmith in this part.** The CTO approved their move too (B3, about $28 a month). On GitHub (PR #1003, runs 44995446453 and 44997229475) the plays were faster: a plays shard took 297 s to 322 s against 310 s on Blacksmith, and the run of its plays 228 s against 257 s. But 2 of 11 shard runs failed, each on one story of `features/connectors` whose first `findByText` did not find its text in 1 s. On Blacksmith, no plays shard failed from 21 to 22 November. The fourth part (below) gives the cause and moves the plays.
- **Short Blacksmith jobs use 2 vCPU when they stay under one minute.** Blacksmith bills each started minute, so a job of 30 s to 60 s on 4 vCPU costs no less on 2 vCPU. The production builds and the layer cache builds of chat-sandbox, codesearch and cost-telemetry took about 20 s (median) on 4 vCPU, and they use 2 vCPU. The other builds took 27 s to 190 s (median, or up to 185 s in 1 of 10 runs) and keep 4 vCPU. Each matrix picks the label of each entry with an expression, and `check-runners.mjs` allows an expression when each label in it is an arm64 Blacksmith label. Migrations keeps 4 vCPU: on 2 vCPU it took 70 s without the converter build (49 s on 4 vCPU). The release job of `deploy.yaml` moves to a GitHub-hosted runner with the other light deploy jobs (third part).
- **A shorter limit for a test shard.** A test shard job stops after 30 minutes (it was 45 and 60). In a full run, `test-suite.mjs` stops a backend or contract shard after 20 minutes (it was 30 and 45), so its named error comes before the job limit.
- **Measured times** of the 2 vCPU builds (PR #1003, runs 44995446453 and 44997229475): the production builds of chat-sandbox, codesearch and cost-telemetry took 17 s to 19 s on 2 vCPU (19 s to 33 s, median, on 4 vCPU). They start after the plan job and end long before the test shards, so they are not on the critical path. The critical path of the full runs of PR #1003 (first job to Merge gate) was 1,121 s (the converter was not yet in the GitHub cache of `main`), 875 s and 886 s (run 44999384010, the final change), against 1,086 s on Blacksmith (15 to 21 November) and 826 s to 915 s in PR #989. The layer cache runs only on a push to `main`, so a pull request cannot measure it on 2 vCPU. No job waits for it, and Blacksmith bills each started minute, so a build of more than 60 s on 2 vCPU costs the same as on 4 vCPU.
- To revert the second part, set the label expressions of the production builds and the layer cache back to `blacksmith-4vcpu-ubuntu-2404-arm`, and set the limits back: the job limit to 60 minutes (contracts and selected) and 45 minutes (backend), and the shard limit of `test-suite.mjs` to 45 minutes (contracts) and 30 minutes (backend).

### Third part of the revision: the light deploy jobs

B5 of the same cost review ([CTX-1505](https://linear.app/ctxpipe/issue/CTX-1505)).

- **The light jobs of `deploy.yaml` run on `ubuntu-24.04-arm`.** These are the image plan, the publish matrix, the ECR digests, the ECR copy, the release, the Forge deploy and the prerelease. The image builds stay on Blacksmith (amd64 and arm64, with the Blacksmith builder).
- **No trust policy changes.** The two ECR push roles (factory `machines/hosted` `ctxpipe-ecr-push`, `machines/previews/base` `preview-mirror-push`) trust the audience, the subject `repo:ctxpipe-ai/ctxpipe:environment:ecr-push` and the `job_workflow_ref` of `deploy.yaml` on `main`. They have no condition on the runner, such as `runner_environment`. The production RCP of `machines/aws-core` lists only the subject. The npm publish of the release and the prerelease uses trusted publishing, which supports GitHub-hosted runners.
- **The Forge deploy restores the pnpm store of `main` from the GitHub cache,** as the release job does. It used the Blacksmith sticky disk. A pull request run cannot write to the cache scope of `main` (`check-secret-jobs.mjs`), and each writer of that scope runs merged code with the frozen lockfile.
- **The publish matrix stays a matrix.** Each publish job takes about 10 s, and the 7 jobs run in parallel. On a free runner one job saves no money, and its serial copies take longer. A later deploy run also reads the digest of each image from the notice of its own check run (`deploy-images.mjs`).
- **The policy test** lists the publish job as a GitHub-hosted job with Docker in its steps (`docker buildx imagetools`, no container). An image reference on `docker.io` in a step is not a Docker command.
- **Speed.** A deploy runs only on a push to `main`, so a pull request cannot measure it. On Blacksmith (15 to 21 November), a deploy run took 280 s (median of 162 runs that built an image) and 124 s (37 runs that built no image). The moved jobs took 4 s to 61 s each, and each waited 6 s to 9 s for a runner. A GitHub-hosted job waited 3 s to 5 s in the CI runs of this revision. The first deploy runs after the merge give the GitHub times. When a deploy is more than 10% slower, move the slow job back to Blacksmith.
- To revert the third part, set the `runs-on` of the moved deploy jobs back to `blacksmith-2vcpu-ubuntu-2404-arm` (plan, publish, digests, ECR copy) or `blacksmith-4vcpu-ubuntu-2404-arm` (release, Forge deploy, prerelease).

### Fourth part of the revision: the Storybook plays

B3 of the same cost review ([CTX-1505](https://linear.app/ctxpipe/issue/CTX-1505)). The CTO (2026-11-22): "B3 just fix the flake".

- **The cause of the failures on GitHub.** Playwright starts Chromium with `--disable-dev-shm-usage`, for a Docker container with a 64 MB `/dev/shm`. Then Chromium keeps the memory that its processes share in files in `/tmp`. On a GitHub-hosted runner, `/tmp` is on the disk. The installs of the job (the pnpm store, `pnpm install`, Chromium and the Storybook build) leave about 1 GB of changed pages in memory. The kernel writes them to the disk about 30 s later (`dirty_expire_centisecs`), that is 20 s to 33 s after the plays start. In that window, a play took up to 1.9 s more, with the CPU of the runner less busy than before, and a Chromium process waited on the disk (state `D`). A play whose first wait has the default bound of 1 s then fails. The stories in the window are the stories at about position 20 to 28 of each shard, and with the current order these are the connector cards. Both failures of PR #1003 were in that window (25 s and 31 s after the start of the plays). The plays were not wrong: their first data comes 50 ms to 160 ms after the play starts. In the same runs, the earlier note "the story was still in `sb-preparing-story`" was wrong: the page was shown (`sb-show-main`), and the log cut the DOM before the story root.
- **The fix.** The play runner ([`scripts/ci/storybook-play.mjs`](../../../scripts/ci/storybook-play.mjs)) removes `--disable-dev-shm-usage` when `/dev/shm` is a tmpfs with 1 GB or more free. A GitHub-hosted runner has a tmpfs of 7.8 GB, and the capture container shares the memory of the host (`--ipc=host`). A Docker container with the default 64 MB and macOS keep the default of Playwright. No play changed.
- **Proof on GitHub (a probe branch, shard 2 of 4, 6 jobs for each lane, 1,068 plays for each lane).** Without the fix: 10 plays took more than 300 ms longer than the median of the same story, all in the window; the most was 1.9 s. With a `sync` before the plays: none in the window (the longest 198 ms). With `/dev/shm`: none in the window (the longest 96 ms), and the shards were 4% faster.
- **The jobs.** The Storybook plays shards and the Storybook required plays run on `ubuntu-24.04-arm`. They use no Docker, and they restore the pnpm store from the GitHub cache, which `main-caches.yaml` fills.
- **Stability and speed on GitHub (PR #1023, run 45016411010, the full run and two reruns of its plays jobs).** 12 plays shard runs and 3 required plays runs, with no failure. In the result records, no play was more than 300 ms slower than on Blacksmith at position 15 to 35 of its shard (in the #1003 trial, 16 plays were), except one story that takes about 6 s on both runner types now and then. Blacksmith: the pull request runs of 21 to 22 November (medians, 23 runs for each shard).

  | Time | Blacksmith | GitHub |
  | --- | --- | --- |
  | Plays shard 1/4 | 325 s | 294 s to 306 s (median 302 s) |
  | Plays shard 2/4 | 307 s | 290 s to 314 s (308 s) |
  | Plays shard 3/4 | 310 s | 284 s to 320 s (317 s) |
  | Plays shard 4/4 | 306 s | 305 s to 318 s (316 s) |
  | All plays shards | 310 s (92 runs) | 307 s (12 runs) |
  | Storybook required plays | 312 s | 302 s to 319 s (311 s) |
  | Queue of a plays job | 6 s | 4 s to 6 s |
  | First job to the end of the last plays job | 496 s | 474 s |
  | First job to Merge gate (critical path) | 1,193 s | 955 s |

  The plays end long before the test shards, in each of the 23 Blacksmith runs and in this run, so they are not on the critical path.
- **Concurrency.** A full run has 5 more GitHub-hosted jobs, about 35 at a time at its peak (the full run of PR #1023 had at most 21). Two full runs at their peak can pass the limit of 60, and then GitHub queues the later jobs. The plays end about 8 minutes before the Merge gate, so a short queue of a plays job does not delay the gate.
- To revert the fourth part, set the `runs-on` of both plays jobs back to `blacksmith-4vcpu-ubuntu-2404-arm` and remove its comment. The change of the play runner can stay: it uses `/dev/shm` only where `/dev/shm` is a large tmpfs.

## Amendment 2026-12-06: Ubuntu 26.04

Each job of this ADR that runs on a GitHub-hosted runner uses `ubuntu-26.04-arm` in place of `ubuntu-24.04-arm` ([CTX-1959](https://linear.app/ctxpipe/issue/CTX-1959)). GitHub made the image generally available on 2026-09-17. The weekly dependency batch reads the label and moves it to the next image (factory `machines/deps/renovate`). The steps do not change: Node, pnpm, Bun, Go and git come from pinned setup actions or builds, and the screenshots run in the pinned Playwright image, so the toolchain record and the baselines stay the same. The image's own curl (8.18) and Docker (29) are newer: two backend tests expect their messages, one test certificate also names `127.0.0.1`, a contract test reads the address from `.NetworkSettings.Networks`, and the ingest telemetry's list of Git error heads has curl's newer `Could not connect to server`. The Blacksmith labels stay on Ubuntu 24.04: no datasource lists them. The other sections keep the label of their date.

## Revision 2026-12-11: every job runs on a GitHub-hosted runner

The CTO (2026-12-11): "we've been moving the actions back and forth several times, why it's not all there already?" Each earlier change moved only a named set of jobs, and no change moved the rest. From 3 to 11 December, the jobs that stayed on Blacksmith cost about $42 for each 30 days ([CTX-2069](https://linear.app/ctxpipe/issue/CTX-2069)).

### Decision of the revision

- **Each arm64 job of each workflow runs on `ubuntu-26.04-arm`.** This includes the production builds, the layer cache, codesearch, migrations, the upgrade job, the nightly jobs, the Changeset Guard, the arm64 deploy image builds, the indexer binaries and the ingestion v2 proof. This replaces the rule "heavy jobs and Docker jobs stay on Blacksmith" and the 2 vCPU rule of the second part above.
- **An amd64 build runs on `ubuntu-24.04` (x64, GitHub-hosted, free for a public repository).** These are the amd64 deploy image builds and the amd64 indexer binaries. A native build is simpler than an arm64 runner with QEMU, and QEMU is too slow for the codesearch toolchain.
- **The deploy image builds use the standard Docker actions** (`actions/checkout`, `docker/setup-buildx-action`, `docker/build-push-action`). They do not import the GHCR layer cache (and until the [amendment of CTX-2080](#amendment-2026-12-11-the-deploy-layer-cache-is-in-the-github-actions-cache), no layer cache). Each job of this repository that asks for `packages: write` can write a tag of the GHCR cache package, also a workflow on a branch before review, so a production image must not import its layers. A cache that only `main` can write needs a new store (a private ECR cache repository with its own role), or the GitHub Actions cache, which evicts layer blobs while their manifest stays (see the layer-cache job). No job uses a Blacksmith sticky disk.
- **The retry action of the Buildx builder is gone.** It retried the start of BuildKit on Blacksmith runners. Each job uses `docker/setup-buildx-action`.
- **One cache store.** `main-caches.yaml` has only one job, pnpm store and converter (it was GitHub-hosted cache). The job Blacksmith cache is gone.
- **Policy.** [`scripts/ci/check-runners.mjs`](../../../scripts/ci/check-runners.mjs) states and enforces the default: a GitHub-hosted arm64 label `ubuntu-<version>-arm` needs no comment. Each other label (Blacksmith, x64, `ubuntu-latest`, an expression) needs a `# runner: <reason>` comment. The `# github-hosted:` and `# amd64:` comments are gone. The policy test no longer checks the Docker steps of a job: each job runs on the same runner type.
- **The pinned git stays.** An update of the GitHub image can change its git version, and the pinned git keeps the keys of the git lanes.

### Consequences of the revision

- No ctxpipe job pays Blacksmith. The Blacksmith provider of `cost-telemetry` stays: other repositories can still use Blacksmith.
- A GitHub-hosted runner has 4 vCPU, 16 GB RAM and about 14 GB of free disk. No job of the measured run below ran out of disk, so no job removes the preinstalled toolchains. The indexer binaries (16 vCPU on Blacksmith) and the ingestion v2 proof (8 vCPU) take longer. Their limits (240 and 360 minutes) stay.
- **Measured times.** Blacksmith: the successful jobs of 3 to 11 December (medians). GitHub: the full CI run 48741123086 and the indexer run 48741122942 of PR #1441. The layer cache and the deploy run only on `main`, so later pushes to `main` measured the deploy (see the amendment of CTX-2080). When a deploy is more than 10% slower, find the slow step before you move a job back.

  | Job | Blacksmith | GitHub |
  | --- | --- | --- |
  | Codesearch real toolchain contracts | 625 s (51 runs) | 707 s |
  | Migrations (fresh schema) | 145 s (131 runs) | 127 s |
  | Upgrade from the previous release | 172 s (44 runs) | 133 s |
  | Changeset Guard | 133 s (133 runs) | 59 s |
  | Production builds (7 images, each) | 19 s to 78 s | 17 s to 27 s |
  | Indexer binaries, arm64 build | about 17 min for the run (16 vCPU) | 30 min |
  | Indexer binaries, amd64 build | about 17 min for the run (16 vCPU) | 48 min |
  | Deploy run with image builds | 324 s (47 runs) | 735 s with no layer cache, 306 s with the layer cache ([amendment of CTX-2080](#amendment-2026-12-11-the-deploy-layer-cache-is-in-the-github-actions-cache)) |

- A deploy image build is cold only on the first run on `main` of its cache scope, or after GitHub evicts an entry of that scope ([amendment of CTX-2080](#amendment-2026-12-11-the-deploy-layer-cache-is-in-the-github-actions-cache)). On Blacksmith, the builds with a warm sticky disk took 14 s to 81 s (median), and the slowest builds of 3 to 11 December took up to 534 s (worker, arm64).
- A full pull request run uses more GitHub-hosted jobs at a time (the production builds and the codesearch contracts join it). Two full runs at their peak can pass the limit of 60 jobs, and then GitHub queues the later jobs.
- To revert one job, set its `runs-on` to a Blacksmith label and add a `# runner: <reason>` comment.

## Amendment 2026-12-11: the deploy layer cache is in the GitHub Actions cache

[CTX-2080](https://linear.app/ctxpipe/issue/CTX-2080). Without a layer cache, a Deploy run that built each image took 735 s, against 324 s on Blacksmith.

- **The deploy image builds import a layer cache from the GitHub Actions cache** (`type=gha`). There is one scope for each image and architecture (`deploy-<image>-<arch>`). The GHCR cache stays out of the deploy, for the reason of the revision above.
- **Only `main` writes the scope that a deploy reads.** The Actions cache is scoped by ref: a run on `main` restores only the entries that a job on `main` wrote, and a run on another ref (a branch or a pull request) cannot write into the scope of `main`. The build jobs write the cache only on `refs/heads/main`. Each job on `main` runs merged code and can write an entry of the scope of `main`. This is the same trust that the release job and the Forge deploy give to the pnpm store of `main`.
- **`mode=min`.** The cache keeps only the layers of the final image. The final images of one deploy are about 6 GB (compressed, both architectures; codesearch is 3.1 GB of it). The repository has 10 GB of Actions cache for all its caches. On 2026-12-11, the caches used 10.6 GB (124 entries). Most of it was pnpm stores of earlier lockfiles (about 0.65 GB each), which GitHub evicts first, because it evicts the entry that was used least recently. A deploy reads a scope only when it builds that image, so the scope of an image that seldom changes (codesearch, 3.1 GB, the slowest build) can also go. Thus a cold codesearch build after some quiet days is expected. `mode=max` would also keep the builder stages and would evict more.
- **An eviction gives a cold build.** When GitHub evicts the cache index of a scope, the build finds no cache and builds cold, with no warning. GitHub can also evict a layer blob while the cache index that names it stays, and BuildKit then fails the build ("BlobNotFound", see the layer-cache job of `ci.yaml`). Thus a failed cached build runs once more with no cache, with a warning annotation, and writes a new index to the scope. A real build error also runs the build two times before the job fails.
- **Measured times** (first job to last job, each run built each image). With no layer cache: 735 s ([run 48759123664](https://github.com/ctxpipe-ai/ctxpipe/actions/runs/48759123664)). The first run after the merge wrote the cache: 792 s ([run 48764499262](https://github.com/ctxpipe-ai/ctxpipe/actions/runs/48764499262)). The next run restored it: 306 s ([run 48766486343](https://github.com/ctxpipe-ai/ctxpipe/actions/runs/48766486343)). Each of its build jobs took 22 s to 37 s, except docs (149 s on amd64 and 124 s on arm64). The time from the push to the end of a run can be longer, because a deploy waits for the deploy before it (`concurrency: deploy-main`).
- **Measured size.** After these two runs, the deploy cache of `main` held 5.6 GB (188 entries), and the other caches of `main` held 3.9 GB. All caches of the repository held 13.7 GB, more than the 10 GB limit, so GitHub evicts entries (see the eviction item above).
