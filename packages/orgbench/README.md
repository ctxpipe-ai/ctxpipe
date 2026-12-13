# OrgBench

OrgBench measures how well a coding agent answers questions about a whole engineering organization. Each question needs a decision trail: linked records of two or more kinds, such as a Jira issue, a design page, a mail thread, a pull request and the code.

The agent is a real harness (Claude Code) in a container. Only the context tools change between two arms. So the difference of the scores shows what the context tools are worth.

- **Real questions.** Each question comes from what people wrote after a date T. The agent sees only the records from before T.
- **Real organizations.** The main data comes from three public open-source organizations: Apache Flink, GitLab and Zulip. Two small data sets come from pytest-dev and OpenMRS.
- **A strong baseline.** The main comparison is with the code checkouts and the MCP tools of each vendor, not with "no context".

## Results

The score of a run is from 0 to 1. Half of it is the share of the needed records that the answer cites. The other half is the share of the correct claims that a panel of three judge models finds in the answer. Each number is the mean of the task means, with Claude Sonnet 5.5 and 3 runs for each task (5 for ctxpipe in Step 22). The interval is a 95% bootstrap interval of the difference, paired by task.

| Step | Tasks | ctxpipe | Code + vendor tools | Difference | Receipts |
| --- | --- | --- | --- | --- | --- |
| 22 | Zulip, dev (9) | 0.699 | 0.492 | +0.208 [+0.093, +0.325] | [step-22](receipts/step-22.json) |
| 23 | Flink, dev (39) | 0.701 | 0.594 | +0.107 [+0.045, +0.162] | [step-23](receipts/step-23.json) |
| 24 | GitLab, dev (32) | 0.665 | 0.553 | +0.111 [+0.063, +0.165] | [step-24](receipts/step-24.json) |
| 25 | GitLab, holdout (7) | 0.720 | 0.678 | +0.042 [−0.048, +0.133] | [step-25](receipts/step-25.json) |
| 26 | Flink, holdout (10) | 0.793 | 0.581 | +0.212 [+0.135, +0.297] | [step-26](receipts/step-26.json) |
| 25 + 26 | Both holdouts (17) | 0.763 | 0.621 | +0.142 [+0.069, +0.215] | |
| 28 | pytest-dev, a new data set: one org, GitHub only (8) | 0.734 | 0.722 | +0.011 [−0.016, +0.036] | [step-28](receipts/step-28.json) |

- **Read the holdout rows first.** We used the dev tasks while we worked on ctxpipe. The holdout tasks ran only at the end.
- **Steps 21 and 22** ran the 9 Zulip tasks of the tier `multi-source` ([tiers.json](runner/tiers.json)), not each of the 27 dev tasks. Each of these tasks needs several sources.
- **Step 22** compared two builds of ctxpipe. The table shows the candidate build (`ctx:c1` in the receipts). The earlier build (`ctx:kept`) scored 0.666. Each other step ran one build: `ctx:kept`, or `ctx` in Step 28.
- **Step 21** ([receipts](receipts/step-21.json)) compared two builds of ctxpipe on the Zulip tasks. Step 22 is the same comparison after fixes of the bench.
- **Step 27** ([receipts](receipts/step-27.json)) ran the Flink dev tasks with the hosted Rovo MCP server of Atlassian in place of the open-source Atlassian server. Its score is 0.581. The difference to the open-source server is −0.013 [−0.055, +0.027].
- **Step 28** found no difference on pytest-dev, where all records are on GitHub. ctxpipe took 8.0 turns for an answer, and the vendor tools took 16.6. With 8 tasks of one org, it is a check of the stages of [YOUR-ORG.md](YOUR-ORG.md) and not a claim about other orgs. The ctxpipe build is the commit [`46dc472`](https://github.com/ctxpipe-ai/ctxpipe/commit/46dc4722c670c6c43701bef5d447ab478619fe0f).
- **OpenMRS** has tasks and data, but no full run yet, so it has no score.
- With the checkout and no context tool, the score is about 0.05 (0.17 on pytest-dev).

We make ctxpipe, so read these results as the results of a vendor. The receipts and the tasks are here so that you can check them. The limits are in [DATASET.md](DATASET.md#known-limits).

## Run it on your org

Paste this into a coding agent, such as Claude Code:

```text
Clone github.com/ctxpipe-ai/ctxpipe, read packages/orgbench/YOUR-ORG.md and run OrgBench on our GitHub org.
Show me the cost estimate before you spend anything.
```

The agent follows [YOUR-ORG.md](YOUR-ORG.md). It takes the issues and pull requests that your people wrote after a date T, makes questions of them, and runs the same benchmark on your code: ctxpipe against the GitHub MCP server, and an Atlassian MCP server when you use Jira or Confluence Cloud. You get a report with the same method and the same charts as our results.

- It runs on your host, in Docker, on macOS or Linux. You need no ctxpipe account. Your model keys pay for it: about $15 for a trial with 9 tasks, and about $65 for 45 tasks.
- The records and parts of the code go to the model providers. [YOUR-ORG.md](YOUR-ORG.md#2-assess-free) names them. Nothing goes to us.
- The sources are the code, the issues and the pull requests of one GitHub org, and optionally Jira projects and Confluence spaces of one Atlassian Cloud site. Support for Jira and Confluence Cloud is new: a dry run passed on a public org, and its agent read Jira. No run has read Confluence yet, and there is no full run yet.

## Run it

This section runs the published tasks. You need:

- a clone of this repository, with Node 24.2 or newer and `pnpm`
- [`uv`](https://docs.astral.sh/uv/)
- Docker with the Compose and Buildx plugins, with access to your home folder
- the model keys of one of the two routes below

1. Install the package:

   ```sh
   pnpm install --filter @ctxpipe/orgbench
   ```

2. Download and check the data of a twin (56 MB for Flink):

   ```sh
   pnpm --filter @ctxpipe/orgbench orgbench fetch flink-v1
   ```

3. Set the model keys. Use one route, not both.

   **OpenRouter.** This is the route of the published results. The OpenRouter account must hold your own Anthropic key (BYOK). A run with another Claude route is not valid.

   ```sh
   export ANTHROPIC_BASE_URL=https://openrouter.ai/api
   export ANTHROPIC_AUTH_TOKEN=…   # your OpenRouter key
   ```

   **A direct Anthropic key.** The agent and the Claude judge use the API of Anthropic. The other two judges (GPT and Gemini) still need an OpenRouter key.

   ```sh
   export ANTHROPIC_API_KEY=…      # your Anthropic key
   export OPENROUTER_API_KEY=…     # for the two other judges
   ```

   For both routes, name the OpenRouter providers that those two judges can use:

   ```sh
   export MODEL_PROVIDER_ALLOWLIST=azure,google-vertex
   ```

4. Run one task. It costs about $0.20. A gateway container holds the model key, and it stops the agent at $1.

   ```sh
   pnpm --filter @ctxpipe/orgbench orgbench run --twin flink-v1 --arms tools --models sonnet \
     --tasks flink-t5-jira-flink-40708 --cap-usd 2 --out ~/orgbench/first-run
   ```

The first run also fetches the code of the organization from GitHub at the commits of the [plan](plans/). The run folder then holds `runs.jsonl` (one record for each run), `report.md` and the transcripts. To write the report again, use `orgbench report ~/orgbench/first-run`.

To run each dev task, remove `--tasks` and set a higher cap. To run the holdout, use `--tier holdout`: its report gives only the aggregates, so that nobody tunes on one task. `runs.jsonl` has each run.

### The arms

| Arm | What the agent gets |
| --- | --- |
| `checkout` | The code of the repositories of the question |
| `tools` | The same checkout, and the vendor tools: the GitHub MCP server, an Atlassian MCP server, and the API of the mailing list or the chat |
| `ctx` | The same checkout, and the ctxpipe MCP |
| `b1plus` | Each repository and each record as files |
| `oracle` | Only the records that hold the answer |

The vendor tools read a local copy of the sources at T. The agent has no web access. The arm `ctx` reads a ctxpipe that runs on your host, and you must first give it the records of the twin.

### Run the arm ctx

You need all that [Run it](#run-it) names, and also [Bun](https://bun.sh), [Rust](https://rustup.rs) and 12 GB of memory for Docker.

1. Install the packages of the repository:

   ```sh
   pnpm install
   ```

2. See what the ingest costs. This step makes no model call:

   ```sh
   pnpm --filter @ctxpipe/orgbench orgbench fetch flink-v1
   pnpm --filter @ctxpipe/orgbench orgbench ingest flink-v1
   ```

3. Ingest the records, with a cap. The cost is mostly embeddings, and the ingest stops at the cap. It can take some hours. When it stops, run the command again: it continues.

   ```sh
   export MODEL_PROVIDER_API_KEY=…   # your OpenRouter key
   pnpm --filter @ctxpipe/orgbench orgbench ingest flink-v1 --cap-usd 5
   ```

   | Twin | Expected cost | Smallest cap |
   | --- | --- | --- |
   | `flink-v1` | $3.99 | $4.79 |
   | `gitlab-v1` | $2.03 | $2.44 |
   | `zulip-v2` | $2.89 | $3.47 |
   | `pytest-dev-v1` | $0.85 | $1.02 |
   | `openmrs-v1` | $10.34 | $12.41 |

   The estimate is $0.05 for each MB of text. Our own ingests cost between $0.04 and $0.05 for each MB.

4. Run a task with the ctxpipe of your clone. It needs the model keys of [Run it](#run-it) and the `MODEL_PROVIDER_API_KEY` of step 3:

   ```sh
   export CTXPIPE_API_KEY="$(apps/backend/evals/bench/stack.sh key flink-v1)"
   pnpm --filter @ctxpipe/orgbench orgbench run --twin flink-v1 --arms ctx --models sonnet --kept HEAD \
     --tasks flink-t5-jira-flink-40708 --cap-usd 2 --out ~/orgbench/first-ctx-run
   ```

   `--kept` names the commit of the ctxpipe build. The builds of our runs are in `configs` of the [receipts](receipts/). A build whose knowledge plane is not that of your clone ingests all records again, with a cap of its own ($6). That cap is too small for `openmrs-v1`: use `HEAD` for that twin.

To stop the local ctxpipe, run `apps/backend/evals/bench/stack.sh down`. It keeps the data.

**The commit of your run is not the commit of the receipts.** The archives have a marker in place of each [key value](DATASET.md#composition), and the SHA of a commit changes with each byte. So the same records have the commit `publicSha` of [arms.json](runner/arms.json). `ingest` stops when your records give another commit. These are all the differences:

| Twin | Record files with a marker | All record files |
| --- | --- | --- |
| `flink-v1` | 14 | 14,301 |
| `gitlab-v1` | 4 | 3,253 |
| `zulip-v2` | 26 | 13,386 |
| `pytest-dev-v1` | 7 | 3,421 |
| `openmrs-v1` | 21 | 6,375 |

Each other record file has the same bytes. The README of the context repository is also not there, and for Zulip two files with instructions for agents (`AGENTS.md` and a skill).

## The receipts

A receipt is the public record of one run: the answer, the score, the verdict of the judges for each claim, the cost, the tokens, the turns and the count of each tool call. `configs` of a file holds the model, the version of the harness and the commits of the code, the data and the ctxpipe builds. The run folder of Step 28 did not record the build: its commit is in the [results](#results). The claims of a task are in `tests/gold.json` of its folder, in the same order. We do not publish the transcripts.

Three results need more than the records of the runs, so [summary.json](receipts/summary.json) holds their counts. Each part gives its method:

- **`goldListedAndOpened`:** how many gold sources each `ctx:kept` and `tools` run of step 23 listed and opened. In that step, the lists `goldListed` and `goldOpened` of a `tools` run are empty, because the runner does not know the Jira, Confluence and mail ids of the Flink tools. Thus the numbers for `tools` come from a count over the transcripts.
- **`searchReplay`:** the searches of the `tools` runs of step 23, sent again to the real public services and to our frozen copies.
- **`earlyRounds`:** the mean scores of steps 0 to 20, which compared ctxpipe with the same records as files.

## More

- [DATASET.md](DATASET.md): where the data comes from, how we made the tasks, and the limits.
- [YOUR-ORG.md](YOUR-ORG.md): the benchmark on your own org.
- [RUNNER.md](RUNNER.md): each part of the runner, the arms, the judge and the mining of new tasks.
- [ADR-075](../../.ai/memory/decisions/ADR-075-orgbench-org-scale-agent-benchmark.md): why the benchmark is built this way.

Tell us what is wrong or missing. If a task is broken, open an issue with the form [OrgBench: broken task](https://github.com/ctxpipe-ai/ctxpipe/issues/new?template=orgbench-broken-task.yml).

## License

The code of this package has the [MIT license](../../LICENSE). The records in the data keep the terms of their sources. See [DATASET.md](DATASET.md#distribution).
