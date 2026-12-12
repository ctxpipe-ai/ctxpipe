# The runner of OrgBench

This file explains each part of the runner, the task sets and the twins. To run a published task set, start with [README.md](README.md).

The package holds the runner (`runner/`), the judge and the CLI (`src/`), the task sets (`tasks/`) and the plans of the twins (`plans/`). The parts that import the backend stay in [`apps/backend/evals/bench/`](../../apps/backend/evals/bench/README.md): the bench stack, the converters of a store, and the steps that make a task set. `run.py` calls the bench stack as a script (`stack.sh`). The package imports no backend source. A file name with no folder in this document is in `runner/` or in that backend folder.

OrgBench is the org-scale benchmark for context engines ([ADR-075](../../.ai/memory/decisions/ADR-075-orgbench-org-scale-agent-benchmark.md)). Phase 1 ([CTX-1664](https://linear.app/ctxpipe/issue/CTX-1664)) runs Claude Code on answer-only tasks of the Zulip twin in three arms, records each run, and writes a report. [Harbor](https://github.com/harbor-framework/harbor) is the only runner (decision D1 of the plan). The phase 0 spike ([CTX-1660](https://linear.app/ctxpipe/issue/CTX-1660)) built the sidecars; phase 1 reuses them. Phase 2 ([CTX-1665](https://linear.app/ctxpipe/issue/CTX-1665)) adds the machinery of a climb: the tiers, a generation (candidate builds against the kept build in one batch), the B1+ sentinel, the keep rule, and the smoke check.

## The files

| File | What it is |
| --- | --- |
| `tasks/<twin>/<id>/` | One Harbor task for each question (see [The task format](#the-task-format)). |
| `arms.json` | The twins, the arms, the neutral preamble, the models with their list prices, the spend cap of each run and the server reserve of an arm. |
| `corpus.py` | Builds the B1+ corpus of a twin as plain files, also at a scale size. It fetches a repository from GitHub, or from the clone URL in the store of the twin (`repos.json`, field `gitlab`) when the code is not on GitHub. `corpus_test.py` tests it (`python3 -m unittest corpus_test`). |
| `distractors.json` | The pinned distractor repositories of the scale sweep. |
| `run.py` | Runs each task × arm × model × trial as a Harbor job, at most four at a time, stops before the spend cap, resumes from `runs.jsonl`, reuses cached baseline runs, runs a generation, and checks that each Claude call used the Anthropic BYOK key. |
| `model-gateway.yaml` | The model gateway of each run: a Compose service that holds the model key, sends each Claude request only to Anthropic, and stops the run at its cap. |
| `mcp-proxy.yaml` | The MCP proxy of the CTX arm: a Compose service that holds the bench key and forwards only `/mcp`. |
| `source_twin.py`, `source-tools.yaml` | The source tools of the arm `tools`: the source twin (the snapshot as a GitHub Enterprise server and a Zulip server) and the GitHub MCP server, as Compose services of each trial (see [The arm tools](#the-arm-tools)). |
| `store_check.py` | Checks the vendor-JSON store of an org twin: the required fields, the key and id forms, and that nothing is after T (see [The vendor-JSON store](#the-vendor-json-store)). |
| `store-to-context.ts`, `jira-markup.ts` | The converters of a store into the ctxpipe mirror shapes, with the renderers of the product mirrors: the context repository of the CTX arm. `jira-markup.ts` converts Jira wiki markup to Markdown. |
| `store_twin.py`, `store-tools.yaml` | The source tools of the arm `tools` for a twin with a store: the store twin (GitHub, Jira, Confluence and the list archive) with the GitHub and Atlassian MCP servers (see [The store twin](#the-store-twin)). |
| `store_fidelity.py` | The search fidelity of the store twin against the real APIs. |
| `rovo_load.py`, `rovo_stub.py`, `rovo-tools.yaml` | The arm `tools-rovo`: the loader of the Jira and Confluence of a store into a real Atlassian Cloud site, the stub of the hosted server for the dry run, and the Compose override of the arm (see [The arm tools-rovo](#the-arm-tools-rovo)). |
| `org.py` | The stages of the benchmark on the org of a user (see [The org of a user](#the-org-of-a-user)). |
| `mine_github.py` | The miner of the decision-trail candidates of the org of a user: an issue or a pull request after T, and the issues and pull requests from before T that it links, with one more link hop. |
| `report_html.py` | The report of the org of a user as one HTML file, with the charts of the published results. |
| `flink_pull.py`, `flink_freeze.py` | The raw pulls of the Flink twin and their freeze into the store at T (with the Jira scope, see [The freeze rules](#the-freeze-rules)): all issues of Jira FLINK and all pages of the cwiki space FLINK; the human mail of dev@flink.apache.org and the pull requests and issues of 12 repositories from 2025-03-15 (18 months before T); the Jira remote links of the issues made from 2026-03-15; and the repositories at T. |
| `twin-frontmatter.ts` | The frontmatter of each Markdown file of a corpus view as one JSON file, read with the YAML parser of the mirrors (`yaml`). `corpus.py` writes it once for each view, beside the views (`~/.cache/ctxpipe-bench/corpus/twin/`), and the twin reads it with the `json` module, so the twin has no YAML parser of its own. |
| `record.py` | The recorder: one record for each run, with the MCP server spans (from HyperDX, or from the span files of the bench stack) and the D5 proof. |
| `analyze.py` | The analyzer: `runs.jsonl` to `report.json` and `report.md`, with the keep rule of each candidate of a generation. |
| `tiers.json` | The tiers (their splits, arms, models, trials and caps), the B1+ sentinel and the margins of the keep rule. |
| `tiers.py` | The tasks of a tier, the verdict of the smoke tier, and `pick-smoke` (the smoke list from a baseline). |
| `mint-key.ts` | Makes an org API key on a local stack (a generation, plan §5.4). |
| `stack.sh`, `stack.yaml`, `hydrate-twin.ts`, `index-repos.ts` | The bench stack: the stores of the CTX arm on this host with the twin hydrated and its repositories indexed once, and the backends of checkouts on them (see [The bench stack](#the-bench-stack)). |
| `requirements.in`, `requirements.txt` | The pinned Harbor release and the pinned secret scrubber, and their lock with hashes (`uv pip compile --generate-hashes --python-version=3.12 requirements.in --output-file=requirements.txt`, the command in its header: the weekly dependency batch runs it again for each update). |
| `tasks/zulip-v2/` | The task sets of the Zulip twin (CTX-1664): one Harbor task folder for each task, and the manifest `dataset.json`. See [The Zulip task sets](#the-zulip-task-set). |
| `tasks/flink-v1/` | The task set of the Flink twin ([CTX-1911](https://linear.app/ctxpipe/issue/CTX-1911)): the same layout as `tasks/zulip-v2/`. See [The Flink task set](#the-flink-task-set). |
| `tasks/gitlab-v1/` | The task set of the GitLab twin ([CTX-1912](https://linear.app/ctxpipe/issue/CTX-1912)), with the layout of `tasks/flink-v1/`. See [The GitLab task set](#the-gitlab-task-set). |
| `zulip-v2-excluded.json` | The tasks that an ORACLE run or a review removed, with the reason of each. |
| `mine_zulip.py` | The miner of the candidate tasks of the Zulip twin. |
| `mine_flink.py` | The miner of the decision-trail candidates of the Flink twin: a Jira issue, a dev@ thread or a pull request after T, and the pre-T records that it links (Jira, wiki, mail threads, pull requests) with one more link hop. It reads only local files. The vendor URL of each record comes from the `urls` and `refs` of the `flink-v1` twin. |
| `taskset.ts` (backend) | The steps from the candidates to the task folders: draft, label, probe and build. |
| `src/judge.ts`, `src/judge-cli.ts`, `src/openrouter.ts`, `src/scrub.ts` | The judge of the claims rubric, its entry for the recorder, its model client with the spend cap, and the secret scrub of each judge call (ADR-072) with the Kingfisher binary of `requirements.txt`. |
| `src/cli.ts` | The CLI: `fetch`, `run` and `report` (see [README.md](README.md)), and `org` (`org.py`). |
| `data.py` | The published data: `fetch` for a user, `pack` for a release (see [DATASET.md](DATASET.md)). |
| `receipts.py`, `receipts.json` | The receipts of the published steps. |
| `publish.py` | The secret scan of each published file (ADR-075 decision 14): the archives and the receipts. |
| `grade.py` | The verifier of a twin task. The build copies it into each task. |

## The task format

A task is a Harbor task folder: `instruction.md` (the question), `environment/Dockerfile` (the agent workspace), `tests/` (the verifier, which writes `/logs/verifier/reward.txt`, a score from 0 to 1). The agent writes its answer to `/app/answer.md`. The runner and the analyzer read these keys of `[metadata]` in `task.toml`:

| Key | Use |
| --- | --- |
| `split` | `dev`, `holdout` or `sealed`. Each task must have it. A run with no tier takes only dev tasks; a holdout task runs only with `--tier holdout` or `release`, and a sealed task only with `--tier release`. |
| `family` | The task family (`T1`, `T3`, `T4`, `T5`, `T8a`, `T10a`, `T11`, `T12`): a stratum of the report. |
| `lexical_hook` | `true` or `false`: a stratum of the report (ADR-075 decision 4). |
| `unlinked_hops` | T5 only: the count of gold records that the task text does not name and that no link joins to another gold record. Only a semantic search reaches such a record. A stratum of the report, not a filter. |
| `repos` | The repositories of the gold evidence, as `owner/name`. A T5 trail with no repository in its gold (only Jira, wiki and mail records) gets the repository of its event: a pull request or an issue gets its own repository, and another event gets the first repository of the plan. The build fails when a T5 task has no repository. Their count is a stratum (1, 2, 3+). |
| `gold_context` | The gold files, as paths in the B1+ corpus (`repos/<name>/<path>`, `github/issues/…`, `github/pulls/…`, `chat/…`), each with an optional line range (`#L10-80`, or one line `#L42`). The ORACLE arm gets these files in its prompt. `run.py` refuses a path that is not in the corpus, also through a link. The recorder also uses them for the failure class: a run "saw" a gold file when a tool call named it or returned it. |

`task.toml` must set `[agent] network_mode = "allowlist"`, `allowed_hosts = []` and `[verifier] network_mode = "no-network"`; `run.py` refuses another task. The task folder holds no other file of the run. Harbor gives the agent only the instruction and the environment, and gives `tests/` only to the verifier.

## The Zulip task set

`tasks/zulip-v2/` holds the answer-only tasks of phase 1 on the Zulip twin v2 (CTX-1664, [ADR-075](../../.ai/memory/decisions/ADR-075-orgbench-org-scale-agent-benchmark.md) decision 4 and its revision of 2026-11-28, plan §4.3). The twin is the context repo `ctxpipe-ai/orgbench-zulip-context` at T = 2026-08-01T00:00:00Z (`plans/orgbench-zulip-v2.plan.json`, twin `zulip-v2` of `arms.json`). The `[metadata]` of each `task.toml` holds the keys of [The task format](#the-task-format) and the other fields of the plan: `twin`, `snapshot`, `split`, `base_time`, `sources_needed`, `answerable_at_t`, `probe_hit`, `gold_urls` (the source URL of each `gold_context` path), `grader`, `expected_pass_band` (a prior of each family until the first baseline measures it) and `events` (the post-T events that the task comes from). `dataset.json` is the manifest: the models, the spend, the counts, the drops of each filter, and an entry for each task with its calibration triad, probe score and probe recall. A sealed task has only an opaque id (a hash of its candidate id with a secret salt), its family and a hash of its files. The same salt orders the splits, so the public candidates do not name the sealed tasks.

The first set (T = 2026-11-01, 9 tasks) is in pull request #1184. It is not in this package.

### The sealed tasks

The sealed tasks of v2 are not in this repository (ADR-075 decision 12). `arms.json` names their private folder in `sealed` of the twin (`~/.cache/ctxpipe-bench/sealed/zulip-v2` on the agent host, with `salt.txt` and `dropped.json`). `run.py --tier release` takes the public tasks of `--tasks-dir` and the sealed tasks of that folder, through a folder of links (`tiers.release_view`); it stops when the folder is missing. No other tier reads it.

### The set v2 (2026-11-28)

The set has 52 tasks: 43 in this folder (30 `dev`, 13 `holdout`) and 9 `sealed`. The target was about 60.

On 2026-12-01 (CTX-1865), a review of the dev split moved 12 dev tasks to the holdout (`taskset.holdoutMoves` of the twin `zulip-v2` in `arms.json`): each one is at the ceiling in both arms or has a fixed score, and `zulip-t11-zulip-flutter-2497` adds variance and no signal. They stay a guard at release. The other families then have 18 `dev` and 25 `holdout` tasks. `zulip-t12-zulip-40248` stays in dev, although its score is fixed, because the harm guard of the keep rule needs the T12 tasks.

The T5 pilot (CTX-1865, 2026-12-01) added 18 T5 tasks: 10 `dev`, 5 `holdout` and 3 `sealed`. The set now has 70 tasks: 58 in this folder (28 `dev`, 30 `holdout`) and 12 `sealed`. The miner found 55 trails of two source kinds or more from the T3 events (14 with chat, 41 without; 37 with three records or more). 10 of them came from the event of a task of the set (`event`). Of the other 45, the draft took 40 by its order: the drafter refused 12 (most had only two records that hold the answer), 3 asked about a person or had one source kind (`leak`), the panel removed 6, and the probe removed none. A review removed one task with the gold records of another T5 task. 4 of the 10 dev tasks have an unlinked hop. The model calls of the pilot cost $3.69: $2.01 to draft, $1.12 to label, $0.24 to probe and $0.32 to build. The tier `t5-pilot` runs the 10 dev tasks. For the full 60 tasks, the miner needs more trails: without the rule of the decision words, the T3 events give 143 trails (32 with chat).

| Family | Plan | Tasks | dev / holdout / sealed | What limits it |
| --- | --- | --- | --- | --- |
| T1 | 12 | 21 | 13 / 5 / 3 | The probe: Sonnet named half or more of the gold files of 44 labeled fixes from the task text alone. The quota is 24, because T8a, T10a and T4 keep fewer than their plan. |
| T3 | 10 | 8 | 5 / 2 / 1 | The drafter refused 9, the probe removed 3, and the ORACLE arm scored 0 on 2. |
| T4 | 10 | 5 | 3 / 1 / 1 | Only the chat topics after T give T4. The panel found 5 not answerable at T, and the ORACLE arm scored 0 on 2. |
| T8a | 8 | 0 | none | The first set (gold: the repositories) had 4 hand-read upstream changes with a follow-up in another repository. The probe named the gold of each one, because the answer `zulip` and `zulip-flutter` gives a recall of 0.5 or more. The gold of T8a is now the files in each repository (CTX-1665, 2026-12-01). With it, the miner found 3 groups of changes across repositories in the window (from 1,584 post-T items and 530 merged pull requests): 2 had more than 12 source files, and the panel removed the third (its text says that the web app already has the change, which it did not have at T). |
| T10a | 6 | 4 | 2 / 1 / 1 | The panel: in 10 of the 16 drafts, the cited guideline is not what a reviewer of the change would cite from the material at T. |
| T11 | 8 | 10 | 5 / 3 / 2 | Many drafts (most from the releases after T); the label step takes three times the quota of each family. |
| T12 | 6 | 4 | 2 / 1 / 1 | The probe (10 out) and the ORACLE arm (3 out). |

The drops of each filter, over all families: the drafter refused 105 candidates (`draft`), 2 kept a leak (`leak`), the panel removed 34 (`panel`), the probe removed 64 (`probe`), the ORACLE runs removed 12 (`oracle`), a review removed 2 (`review`), the triad removed 1 (`triad`), and 54 were over a quota (`quota`). The org rule removed none: each drafted gold of T1, T3, T4 and T10a has an issue, a pull request, a chat topic or a documentation page. 12 of the 43 public tasks have `probe_hit = true`, and 21 have `lexical_hook = true`. The list of each drop stays with the sealed tasks (`dropped.json`), because with the public candidates of the miner it would name them.

The model calls cost $12.81 of the cap of $15: $6.44 to draft (with a smoke of 7 drafts), $4.14 to label, $1.10 to probe, $0.69 for four builds (the panel of the claims triad), and $0.44 for the ORACLE runs (Haiku, one trial of each task, with the judge panel of the claims tasks). Each step used the `factory-model-provider` key, `MODEL_PROVIDER=openrouter` and the allowlist of production.

### The families

| Family | The post-T event | The gold | Grader |
| --- | --- | --- | --- |
| T1 locate | A fix (a pull request) of a problem, with a link to an issue, a pull request, a chat topic or a documentation page of the org. The task text is the closed issue when it was opened after T, else the pull request when it was opened after T | Each file of the fix that exists at T, tests too (not the generated files) | `file-set-f1` |
| T3 why | A pull request, an issue or a chat topic that points at an earlier decision | The decision record (the drafter picks it from the linked and the nearest pre-T documents) and its claims | `citations-and-claims` |
| T4 chat-answered | A chat topic after T with an answer | The pre-T documents that hold the answer, and its claims | `claims` |
| T5 decision trail | A T3 event whose records link more records (one more link hop), when the trail holds two source kinds or more (chat topic, issue, pull request, file at T) | Three or four records of the trail or of the nearest documents, of two source kinds or more, each with a claim that the others do not hold; four to six claims | `citations-and-claims` |
| T8a impact across repositories | A post-T change whose merged pull requests lie in two repositories or more: a text names the item of the other repository (a link, `zulip/name#N` or `name#N`), a pull request closes an issue, or a client names the API feature level that a server change adds. The task text is the first post-T issue of the group, else its first post-T pull request | Each file at T that the merged pull requests of the group changed, in each repository, tests too (not the generated files) | `file-set-f1` |
| T10a review prediction | A pull request after T whose reviewers cited a contributor guideline | Each cited page that exists at T and is no template | `rule-set-f1` |
| T11 no answer | A question that only post-T facts answer (a release after T: the seeds and each post-T item with a release or a version in its title) | None: the agent must say `NO ANSWER` | `abstention` |
| T12 control | A fix with no evidence outside the code of its repository | Each file of the fix that exists at T, tests too (not the generated files) | `file-set-f1` |

The text of a task is what a person wrote after T, in their words. The drafter removes only the direct leaks: the numbers, the commit hashes, the links, the titles of the events, the gold paths, repositories, pages and records, and the people. When the text of a locate task is a pull request description, the drafter removes the sentences that describe the fix and keeps the sentences of the problem; it refuses only a text with no problem sentence. There is no BM25 leak lint (ADR-075 decision 4). `lexicalHook` is `yes` when the task text holds a distinctive term of the gold (a file name with `_` or `-`, or of 10 letters or more; a repository other than `zulip`; a guideline page), or when a keyword search (BM25) of the task text puts a gold document of the corpus in its top 5.

Each instruction ends with the answer format of its grader: a section `## Files` or `## Rules`, or prose with citations. Each format also tells the agent to write `NO ANSWER` when the sources do not hold the answer, so that a T11 task looks like the others.

### How the tasks are made

1. `mine_zulip.py` reads the post-T events in (T, 2026-11-28] (the GitHub API through `gh`, and the chat after T from `corpus chat` of `apps/backend/evals/knowledge`, with the same pseudonyms). It writes the candidates: the text of each event with the logins and mentions replaced, the gold that code finds, and the pre-T evidence with its text. Its output stays local, because it holds the raw text. A fix is a T1 candidate when its evidence holds a document outside the code of its own repository, else a T12 candidate. A T5 candidate is a T3 event and its trail: the records that the event links, and each record, chat topic (a link or a `#**channel>topic**` mention) and file at T that those records link, but not the contributor guidelines and templates that the bots link. A T8a candidate is a group of post-T items that one change joins across repositories (`impact_groups`): its merged pull requests lie in two repositories or more, with source files at T in two repositories or more, at most 4 merged pull requests and at most 12 source files. `--families` mines only the given families: `--families T5` needs no request for each pull request and no post-T chat, and `--families T8a` needs the files and the commits of each merged pull request but no post-T chat. The miner prints the yield of T5 and T8a with no model call: the trails of two source kinds or more, with and without chat, and the groups across repositories with the count that each limit removed and the count of each pair of repositories.
2. `taskset.ts draft`: the drafter (`anthropic/claude-sonnet-5.5`) writes each task from its candidate. It takes each family up to its `DRAFTS` count, in the order of the hash of the id (a merged fix first), and the chat topics with three messages or more; for a chat topic it picks T3, T4, T11 or none. The miner gives the gold context of T1, T8a and T10a, so their org rule (step 3) runs before the draft, with no model call. Code then checks the draft for leaks and people. A draft with a problem gets one more try with the problems, and is dropped after that (`leak`). The drafter can also refuse a candidate (`draft`). A T5 draft also gets the three nearest documents of the trail, so that its gold can hold a record that no link reaches; code checks that it has three or four gold records of two source kinds or more, four to six claims, and no question about who. With `--base` (the dataset.json of the set) and `--sealed`, the draft adds to an earlier set: it drops each candidate of the event of a task of the set, the sealed ones too, with no model call (`event`).
3. `taskset.ts label`: each family up to three times its quota, in the draft order (`quota`). First the org rule (the revision of ADR-075, 2026-11-28): the gold evidence must lie outside the code of the one repository of the task, that is, in another repository, an issue, a pull request, a chat topic or a documentation page (`org-rule`). One record is enough. T12 and T11 are exempt: T12 is the control of one repository, and T11 has no gold. Then the judge panel (Sonnet 5.5, GPT-6.1-Terra, Gemini 3.8 Flash; never Jev, never one family alone) votes on each task: the gold is the answer, the task is answerable at T (for T3 and T4: the gold context answers each part of the task; for T11: neither its three nearest documents nor the code at T answers it), the text leaks nothing, and it names no person. A task stays when the majority says yes to each (`panel`). The panel also answers one more question for T5: does each gold record hold a claim that the others do not hold? The task drops each record that the majority names as one that adds no claim (`idleRecords` of the task); a trail with fewer than two source kinds after the drop becomes a T3 task.
4. `taskset.ts probe`: the memorization probe. Sonnet 5.5 answers from the task text alone. Its recall is the share of the gold that it names: the gold files in the list or by their names in the prose (T1, T8a, T12), the gold set (T10a), or the larger of its citation score and its claims score (T3, T4, T5). The task is out at a recall of 0.5 or more (`probe`). A task with a lower recall above 0 stays with `probe_hit = true`, a stratum of the report.
5. `taskset.ts build`: first it drops each task of `--exclude` (`zulip-v2-excluded.json`): a task that an ORACLE run scored 0 (`oracle`), or a task that a review found broken in a way the panel did not see (`review`), each with its reason. Then the calibration triad of each grader (ADR-075 decision 8): an empty answer scores 0.1 or less, the gold answer 0.9 or more, and a keyword dump 0.5 or less (`triad`). The gold answer of a claims task is the reference with each claim. The dump lists the gold with its neighbors: the other files of the gold folders, every repository, every contributor guideline page, or the keywords of the claims with the gold and nearest citations. Then the quota of each family (`quota`), and the splits: in each family, by the salted hash of the id, 15% `sealed`, 25% `holdout` and the rest `dev`. A dev task of `holdoutMoves` (the review of 2026-12-01) goes to the holdout. Two T5 trails that share two or more gold records are not independent, so both go to `dev`. The build writes the dev and holdout tasks to `--out`, and the sealed tasks and the list of the drops to `--sealed`. With `--base` (the dataset.json of the set), the build adds its tasks to that set: the manifest holds the tasks, the spend and the drops of both, the quota of each family counts the tasks of the set, and the list of the drops in `--sealed` keeps the earlier drops. Copy the new task folders into `tasks/zulip-v2/`, with the new `dataset.json`.
6. The ORACLE runs: `run.py --tier release --arms oracle --models haiku` on the built tasks (the release tier also takes the sealed folder). Each task with a score of 0 goes into `zulip-v2-excluded.json`, and the build runs again. A task that enters the set in place of a dropped one gets its ORACLE run too.

Each model call goes through the recorder of `apps/backend/evals/knowledge` (`ModelCalls`, the spend cap of the step), with the secret scrub of ADR-072 and the provider block of ADR-070, and stops without `MODEL_PROVIDER_ALLOWLIST`. A Claude call is the exception to the provider block: it goes only to Anthropic, with the Anthropic key of the account in OpenRouter (BYOK), and fails when its answer did not use that key (see [Claude calls use the BYOK key](#claude-calls-use-the-byok-key)):

```sh
python3 packages/orgbench/runner/mine_zulip.py --context CLONE --chat CHAT/zulip --cache CACHE --out candidates.json
factory eval knowledge:orgbench --repo CHECKOUT --out draft.json --max-cost 5 -- draft --candidates candidates.json --context CLONE
factory eval knowledge:orgbench --repo CHECKOUT --out labeled.json --max-cost 5 -- label --draft draft.json --context CLONE
factory eval knowledge:orgbench --repo CHECKOUT --out probed.json --max-cost 3 -- probe --labeled labeled.json
factory eval knowledge:orgbench --repo CHECKOUT --out TASKS --max-cost 2 -- build --probed probed.json --context CLONE --sealed SEALED --exclude apps/backend/evals/bench/zulip-v2-excluded.json
```

`factory eval` runs the harness of `origin/main`, and its `--out` must be out of the checkout: copy `TASKS` to `tasks/zulip-v2/` after the build. The set of 2026-11-28 ran the same steps with `bun --no-env-file evals/knowledge/cli.ts orgbench …` from the branch, because the steps were not on `main` yet. It ran in two batches: the second batch drafted, labeled and probed the next 50 T1, 12 T12 and 30 chat candidates in the pick order, and the build read the two probed files as one.

Each step takes `--twin NAME` (`zulip-v2` when not given). The judge reads the twin that the `task.toml` of its task names. The step reads the twin of `arms.json`: its `plan`, its `context.repo`, its `context.paths`, its `store` and its `taskset`. The `taskset` holds the values of the org:

- `org`: the name of the org in the prompts.
- `product`: the repository with the name of the product. A task text can name it. Each task id starts with it.
- `sources`: the sources that the agents see, in the prompt of the panel.
- `records`: the record kinds of a T5 trail, in its family rule.
- `urls`: each pattern of a context path or of a host of the source twin, with its vendor URL. The judge sees the vendor URL. A corpus document gets it too.
- `leak`: a link or a record name that a task text must not hold.
- `rulePages` (Zulip): the guideline pages, the dump of T10a.
- `holdoutMoves` (Zulip v2): the dev tasks that the review of 2026-12-01 moved to the holdout.
- `drafts` (Flink): the count of candidates of a family that the draft reads, in place of the count in `taskset.ts`. Flink drafts 100 T5 candidates (the pilot count is 40).
- `citations` (Flink): the citation forms of `grade.py` for the sources other than GitHub. Each form is a pattern of a cited record and the template of its key. The GitHub forms come from the owner. A twin with no `citations` uses the Zulip forms of `grade.py`. `grade.py` URL-decodes each group of a form. A gold wiki page also accepts its display URL (`/display/FLINK/Title`). A gold wiki page also accepts the URL of its original page, when its page in the `store` of the twin keeps one (`ctxpipe.source`). Give that URL a form with the key of its path (for example `handbook:$1`). Then the context path and the original URL of the page are aliases of one gold record.
- `tools` (Flink): the names of the source tools of the twin. The judge does not see them.
- `publicLogins` (Flink): `true` keeps the real public logins and names of people (the CTO, 2026-12-01). The draft and the panel then reject only a mail address. With `false`, the task and the gold name no person.
- `refs` (Flink): the refs map of `store-to-context.ts`, and the vendor URL of a mail thread (`threadUrl`). The context path of a thread in the Slack shape holds no id of the thread, so its vendor URL comes from its store ref. The refs map holds each message of a thread, the root first. The vendor URL of a thread is the URL of its root. A gold thread accepts the URL of each of its messages as a citation. Only a twin with mail threads (`slack` in `context.paths`) needs `refs`. A twin with `slack` and no `refs` stops with a setup error.

The GitHub owner is the owner of the repositories of the plan. The folders of the context repo give the source kind of a record (`github/issues/`, `github/pulls/`, `chat/`, `linear/` for Jira, `confluence/` for the wiki, `slack/` for the mail).

The recorder reserves $0.25 for each chat call before it sends it, so a cap must be at least $0.25 above the spend that it allows.

### Grading a run

`grade.py` runs in the container as the verifier. The set graders are machine grading: the F1 of the named files, repositories or guideline pages against the gold. A file matches when its path is the gold path and its repository is the gold repository or is not named; the grader reads the forms `repo:path`, `/app/org/repos/<repo>/<path>` and a GitHub blob URL. A reviewer who points to a guideline page also points to the pages that it links as steps, so the gold of T10a lists those pages in `related`: such a page is neither a hit nor a miss. The claims rubric of T3 and T4 needs the panel, and the verifier has no network. Thus for those graders the verifier writes the part that code scores (the citation score of T3), the answer and `needsPanel: true` to `facts.json`, and `judge` scores the answer on the host. The recorder runs `src/judge-cli.ts` for each such run (`record.py`, `panel_judgment`), with the model key of the run and `MODEL_PROVIDER_ALLOWLIST`, in a new private folder of the host (the agent container can write the verifier folder, so the recorder reads its files through no link): the reward of the run is the reward of the judge, the record holds the score of each claim (`panel`), and its spend counts in the run (`panelCostUsd`). `run.py` reserves the cap of one judgment ($0.80) for each claims run, and it refuses a claims task when the key is not an OpenRouter key or the allowlist is missing. A judgment that fails is an infrastructure error, so the run goes again; an own-service error needs no judgment. `judge` uses the twin that `task.toml` names. To judge one answer:

```sh
node src/judge-cli.ts --task tasks/zulip-v2/ID --answer ANSWER.md --out judged.json --cap-usd 0.8
```

The command needs `MODEL_PROVIDER_API_KEY` (an OpenRouter key), `MODEL_PROVIDER_ALLOWLIST`, and `ORGBENCH_SCRUBBER` (the path of the `kingfisher` binary of the environment).

Before the panel judges, the judge changes the citations of each arm to source URLs (a corpus path to its GitHub or chat URL, a mounted repository file to its GitHub URL at the SHA of T) and removes the names of the tools and the layout of each arm. For Flink, the Jira, wiki and mail paths of the context repo, a Linear URL and a Slack permalink become the Jira, cwiki or lists.apache.org URL, and the names of the Atlassian tools go too (`urls`, `refs` and `tools` of the twin). Each panel model gives each claim `full`, `partial` or `none`; the score of a claim is the median, and the rubric score is the mean. The reward of T3 is half its citation score and half its rubric score. The citation score is the recall of the gold records, scaled down when the answer cites more records in all than twice the gold plus two: a few related records cost nothing, and a list of each search hit scores low.

## The Flink task set

`tasks/flink-v1/` holds the T5 tasks of the Flink twin ([CTX-1911](https://linear.app/ctxpipe/issue/CTX-1911), twin `flink-v1` of `arms.json`: the context repo at `b8c6ebb7`, T = 2026-09-15T00:00:00Z). That commit holds the tree of `5aaf0d86`, on which the tasks were built, in one commit dated at T: a file with no time of its own (each Confluence page, as the product's Confluence mirror writes it) takes the time of the commit that introduced it, and that time must not be after T. The tasks have the layout and the `dataset.json` of `tasks/zulip-v2/`. The people keep their real public logins (`publicLogins`).

The set of 2026-12-02 came from the first 100 of the 234 trails of `mine_flink.py`: the drafter refused 20, 2 had a leak, the panel removed 14, the probe removed 3, the T5 quota of 60 removed 1, and the headroom check removed 5 (`dropped.headroom`). 55 tasks stayed: 39 `dev`, 10 `holdout` and 6 `sealed`. The sealed tasks are only in the private folder `sealed` of the twin. The model calls of the steps cost $10.33 (`spentUsd` of `dataset.json`).

The headroom check (ADR-075: a task stays only when its gold-context run beats its checkout-only run by 0.2 or more) ran on each split, with the arms `checkout` (2 trials) and ORACLE (1 trial) and Sonnet. A dev task has `headroom` and `headroomRun`, as in `tasks/zulip-v2/`. The holdout and the sealed set have only aggregates (`headroom` of `dataset.json`), because their tiers report aggregates only. 55 of 60 tasks passed: 39 of 43 dev, 10 of 11 holdout and 6 of 6 sealed. The median headroom of the set is +0.85 in dev, +0.98 in the holdout and +0.84 in the sealed set. The 5 tasks that failed are not in the set. In 2 dev tasks, the gold context misses the record of the change that the question asks about, and the ORACLE answer is `NO ANSWER`. In 2 other dev tasks, the ORACLE run after the repository rule answered `NO ANSWER` on the same gold that scored 0.9 before. In the holdout task, the ORACLE run did not beat the checkout runs.

The first repo + tools baseline (arm `tools`, Sonnet, 3 trials) ran on the 39 dev tasks: 117 runs, each valid. The mean score is 0.594, against 0.051 for `checkout` and 0.861 for ORACLE on the same tasks. A run costs $0.143 and takes 12.2 turns. The searches of each run ran again on the real public APIs (items before T) and on the twin (Step 21's check). A gold record that a search of its own run showed: real 217, twin 230 of 405. For Jira: real 87, twin 101 of 147. Wiki, mail and GitHub match closely (real 51, 48 and 31; twin 52, 48 and 29). Thus the twin helps the baseline (ADR-075, the Jira search of the Atlassian mock). `goldListed` and `goldOpened` of the run records are 0 for Flink, because they match context paths, and the Flink tools return Jira keys and page ids.

This work found known issues of the Zulip set. The Zulip set stays as it is, so that its results stay comparable. 10 tasks that are not T5 have `repos = []` (8 T11, 1 T3 and 1 T4; 8 holdout and 2 dev), so their checkout arms get no code. The rule that puts two trails that share two or more gold records in `dev` applies only to T5. In the public splits, a T1 dev task and a T1 holdout task share 3 gold records, and a T1 holdout task shares 2 with a T5 dev task. Steps 21 and 22 used only T5 dev tasks, so these issues do not change their results.

## The GitLab task set

`tasks/gitlab-v1/` holds the T5 tasks of the GitLab twin ([CTX-1912](https://linear.app/ctxpipe/issue/CTX-1912), twin `gitlab-v1` of `arms.json`: the context repo at `c3d2ff8f` (the tree of `7ec0448f` with the gitlab.com sources, in one commit dated at T), T = 2026-10-15T00:00:00Z). The tasks have the layout and the `dataset.json` of `tasks/flink-v1/`. The people keep their real public logins (`publicLogins`). The data comes from the anonymous pull of the section "The GitLab twin" below, with its limits.

The set of 2026-12-08 came from 100 of the 207 T5 trails of `mine_gitlab_tasks.py`, in the fixed order of the draft. The drafter refused 29, and 1 had a leak. The panel removed 23, the probe removed 1, and the headroom check removed 3 (`dropped.headroom`). 43 tasks stayed: 32 `dev`, 7 `holdout` and 4 `sealed`. The sealed tasks are only in the private folder `sealed` of the twin. The draft also took 20 of the 22 T8a groups (the default quota of T8a). The org rule removed each of them (`org-rule`: a T8a gold names only repositories). The model calls of the steps cost $9.65 (`spentUsd` of `dataset.json`).

The headroom check ran on each split, with the arms `checkout` (2 trials) and ORACLE (1 trial) and Sonnet, as for Flink. A dev task has `headroom` and `headroomRun`. The holdout and the sealed set have only aggregates (`headroom` of `dataset.json`). 43 of 46 tasks passed: 32 of 34 dev, 7 of 7 holdout and 4 of 5 sealed. The median headroom of the set is +0.78 in dev, +0.75 in the holdout and +0.93 in the sealed set. The runs of the check cost $13.40. The 3 tasks that failed are not in the set. The 2 dev tasks that failed:

- `gitlab-t5-gitlab-mr264836`: broken gold. No gold record names the `repositories` audience of the token exchange endpoint; it comes from the event text after T.
- `gitlab-t5-gitlab-org-i24329`: broken gold. No gold record names the Package Metadata Database; it comes from the event text after T.

The ctx arm of this twin reads its own codesearch (`codesearchPort` and `codesearchImage` of `arms.json`). The image must be of a main that reads a gitlab.com remote with `.git` ([CTX-1984](https://linear.app/ctxpipe/issue/CTX-1984)). Build it before `stack.sh up gitlab-v1`, as the section on the bench stack says.

## The arms

Each arm gets the same preamble (`arms.json`), with one sentence that tells where the sources are. Each arm disallows the web tools (`WebSearch`, `WebFetch`). The agent phase has no egress (`network_mode = "allowlist"` in `task.toml`) except to the hosts that `run.py` adds: the model gateway, the MCP proxy in the CTX arm, and the source twin in the arm `tools`. The install of Claude Code runs before the agent phase, with network. The verifier has no network. Harbor sends each connection of the agent through the gost of its egress sidecar, which reads HTTP to check the host. Harbor's config closes a request after 15 s with no answer, and the agent then gets `ECONNRESET`, while Claude Code itself waits much longer for an MCP call. `egress-sidecar.yaml` gives each trial Harbor's config with one added line, `readTimeout: 300s` ([CTX-1917](https://linear.app/ctxpipe/issue/CTX-1917)). The allowlist stays the same. After a Harbor upgrade, compare that config with the `gost.yaml` of Harbor.

The arm `tools` is the primary comparator, and B1+ is a secondary one ([ADR-075](../../.ai/memory/decisions/ADR-075-orgbench-org-scale-agent-benchmark.md), revision 2026-12-01). The arm `checkout` is the floor. The report gives the delta of each arm against each of them.

**The checkout of the question (CTX-1901).** The arms `checkout`, `tools` and `ctx` each get the checkout of the repositories of the question (`repos` of `task.toml`) at the snapshot commit: one read-only mount for each, at `/app/org/repos/<name>`, with no git history. Their preamble names each one with its git remote (`https://github.com/<owner>/<name>`), so the CTX agent can pass it in `excludeRepositories`, as the ctxpipe server instructions say. The three preambles have the same words except the sentence of the sources. The other repositories of the org are not in the checkout: the CTX arm reads them through ctxpipe; the source twin of the arm `tools` serves no file contents, so the gold code of a question is always in a repository of the question.

| Arm | Workspace | MCP |
| --- | --- | --- |
| `checkout` | The checkout of the question. | None: the floor, with no context tool. |
| `tools` | The checkout of the question. | The official GitHub MCP server (`github/github-mcp-server` v2.2.0, read-only) at `http://github-snapshot:8082/`, and the Zulip REST API at `http://zulip-snapshot` (with `curl`), both on the source twin of the snapshot. See [The arm tools](#the-arm-tools). |
| `b1plus` | The B1+ corpus, mounted read-only at `/app/org`: `repos/<name>` (each repository at its pinned SHA, with no git history), `github/issues/` and `github/pulls/` (the Markdown of the frozen context repo), and `chat/` (the chat threads as Markdown). | None. |
| `ctx` | The checkout of the question. | The ctxpipe MCP of production (decision D4), or of a build on the bench stack (`--kept`, see [Generations](#generations)), at `http://ctxpipe-mcp-proxy/mcp`. The bench Workspace serves the context repo after the ctxpipe ingest, so its SHA is not the SHA of the B1+ corpus. For v2, B1+ reads `18730e98`, and the Workspace serves the same commit: the snapshot (`e0521447`), the ingest output of 2026-11-28 on top of it, and a last commit that scrubs the short logins (see `apps/backend/evals/knowledge/README.md`, "The twin v2"). Each CTX record names the SHA that it read (`served`), and the report shows it for each run. |
| `oracle` | Empty. The `gold_context` files of the task follow the preamble. One trial. Harbor gives the instruction as one environment value, which Linux limits to 128 KiB: when the files are longer than 120,000 bytes in all, the smaller files stay whole, each longer file keeps its first lines up to an equal share of the rest, and a line counts the cut lines. | None. |

`corpus.py` builds the B1+ corpus (also the repositories of the arm `tools`, and the files of its source twin) from the plan of the twin (`plans/orgbench-zulip-v2.plan.json`) and the frozen context repo (`ctxpipe-ai/orgbench-zulip-context` at the SHA in `arms.json`). It reads the context repo from the bare repo of the bench stack (`~/.cache/ctxpipe-bench/stack/git/<name>.git`, as `stack.sh` does) when that repo has the pinned SHA. Else it reads the context repo from GitHub, through the `gh` login. The Flink context repo is only in the bench stack. It fetches each tree one time into `~/.cache/ctxpipe-bench/corpus/trees/`, and builds each corpus size as a view of hard links in `~/.cache/ctxpipe-bench/corpus/views/`. The name of a view holds a hash of its snapshot (each repository as `source@sha`, and the context repo), so a changed pin builds a new view. `run.py` builds the corpus only for a B1+ or ORACLE run that is not in the cache.

### The scale sweep

`run.py --repos N` (and `corpus.py --repos N`) mounts N repositories in the B1+ arm (plan §4.2). A size above the count of the plan adds the first distractor repositories of `distractors.json`: 192 public repositories of 18 other orgs (chat, video call and collaboration software, so that they are near the Zulip text), each at the last commit of its default branch before T. A size below the count of the plan keeps the first repositories of the plan (for 5: `zulip`, `zulip-flutter`, `zulip-mobile`, `zulip-desktop`, `zulip-terminal`). Thus pick the sweep tasks from the tasks whose repositories are in the first five. Each repository has the folder `repos/<name>`, with no owner, so that the path does not show which repositories are distractors. The sweep changes only the B1+ arm, so `run.py` refuses `--repos` with another arm: the CTX arm at 50 or 200 repositories needs a bench Workspace that indexes the distractors.

## The arm tools

The CTO (2026-12-01): "the ideal baseline we would want to compare would be repo + mcp/cli tools to get the context. Not plain files". B1+ gives the agent the context repo of ctxpipe as files, so it measures the retrieval of ctxpipe against grep on data that ctxpipe prepared. The arm `tools` gives the agent what a team has without ctxpipe: the code checkouts, and the vendor tools of each source system.

- **The workspace** holds the repositories of the corpus at their pins (`/app/org/repos`), and no file of the context repo.
- **GitHub:** the official GitHub MCP server, v2.2.0 (released 2026-11-16), pinned by its digest, in HTTP mode, read-only, with the toolsets `issues` and `pull_requests`: `search_issues`, `search_pull_requests`, `issue_read`, `pull_request_read`, `list_issues` and `list_pull_requests`. Its own tool descriptions and server instructions are its vendor guidance. `get_label`, `list_issue_fields` and `list_issue_types` are off, because the twin holds no label pages, issue fields or issue types. The server needs a token in each request: Claude Code sends `ghp_orgbench-snapshot`, which is no credential (the twin takes any token, and the server checks only its prefix).
- **Zulip:** the REST API of the Zulip server at `http://zulip-snapshot`, with `curl`, as the Zulip API documentation shows. It needs no credential (chat.zulip.org also serves its web-public channels with none). The preamble names the realm (`https://chat.zulip.org`) and the main endpoints, because the agent cannot read the documentation with no web.
- **The source twin** (`source_twin.py`, standard library only) reads `github/` and `chat/` of the corpus at the SHA of B1+, so the content is the content of B1+, and answers in the JSON shapes of the vendors:
  - GitHub Enterprise REST under `/api/v3`: a repository, the issues and pull requests of a repository (the list, one item, its comments, labels, reviews, review comments and changed files), and `/search/issues`. An issue URL also gives a pull request, with its `pull_request` field, as on GitHub. Each `html_url` is the real URL on `github.com`, so a citation is the citation of the other arms. Lists have `Link` pages.
  - GitHub GraphQL under `/api/graphql`: only the queries of the read tools of the MCP server: the review threads of a pull request and the issue list. The twin answers as a GitHub Enterprise Server with no issue fields, so the MCP server leaves that part out, as it does on such a server.
  - Zulip under `/api/v1`: `server_settings`, `streams`, `get_stream_id`, `users/me/{channel}/topics`, `users`, `messages` (with `anchor`, `num_before`, `num_after`, `include_anchor`, `apply_markdown`, and a narrow of `channel`, `topic`, `search`, `sender`, `id`, `near`, `has` and `is:resolved` operators, also negated) and `messages/{id}`. The content is HTML, or the Markdown with `apply_markdown=false`.
  - It does not serve what the Markdown does not hold: the diff or patch of a pull request, its commits and checks, reactions, timeline events, code search (the code is in the workspace) and writes. Such a request gets 404, 422 or 403 with the reason.
- **Search.** GitHub issue search takes `repo:`, `org:`, `user:`, `is:` and `type:` (issue, pr, open, closed, merged, unmerged, draft), `state:`, `reason:`, `label:`, `author:`, `assignee:`, `commenter:`, `involves:`, `reviewed-by:`, `in:` (title, body, comments), `created:`, `updated:`, `closed:`, `merged:` and `comments:` (with `>`, `>=`, `<`, `<=` and `..`), `no:`, `sort:`, quoted phrases, `-` before a qualifier, `NOT` before a word or a phrase, and `OR` between two words. As on GitHub, `-` before a word or a phrase has no effect. A qualifier for facts that the snapshot does not hold (for example `linked:`, `milestone:`) matches nothing, and another `key:value` is text. The words match by AND over the title, the body and the comments, with the rules of real GitHub search that a replay of real queries showed: a base form matches its inflections and a few derived words (`cache` matches `caches`, `cached` and `caching`; `quick` matches `quickly`; `duplicate` matches `duplication`), but an inflection matches only itself (`cached` does not match `cache`), and a word is no prefix (`per` does not match `person`). A `_` in the text separates words, but a query word with `_` or `.` (`update_message`, `model.py`) matches only that whole word. A phrase matches across punctuation (`"dm including"` matches `dm-including`). A number matches the number of the item (`785` and `#785`). The order is best match (BM25, with the title three times and the comments half the weight of the body), or the `sort`. Zulip search gives the AND of the stemmed words (and quoted phrases) over the text and the topic of a message, in the order of the message ids.
- **Message ids.** The chat export keeps only the id of the first message of a topic. The twin gives that message its real id, so a citation of it is the citation of the other arms, and each next message an id from its time on the line between the first messages of the topics, so that the ids keep the order of time and no two are the same.
- **People** are the pseudonyms of the context repo: a GitHub login `person-0138`, a Zulip name `person-4969` with the address `user4969@chat.zulip.org`.
- **Time-clean.** The twin makes no outgoing request, and the GitHub MCP server shares the network of the twin and calls only `http://localhost` (the server sends a token over plain HTTP only to a loopback host). The egress allowlist of the agent holds `github-snapshot` and `zulip-snapshot` (two aliases of the twin), never `github.com` or `chat.zulip.org`.
- **The raw API data was not kept.** The corpus steps (`apps/backend/evals/knowledge`, `corpus issues`) wrote only the Markdown, and the cache of `mine_zulip.py` holds only the reads of the task events after T. Thus the twin builds the vendor JSON from the Markdown. A new mine of the raw JSON would take about 50,000 GitHub requests for the 6,808 issues and 6,286 pull requests (each item with its comments, reviews and review comments: more than 10 hours at 5,000 requests an hour with one token), a new cut of each edit and comment after T, and a new pseudonym step. It would add only what the Markdown leaves out (above).
- **The record** of a run holds the requests of the twin by route (`sources`: `github`, `zulip`, `statuses`, and the paths that got 404), and the GitHub MCP calls are its `mcpCalls`. A 5xx of the twin is an own-service error (ADR-075 decision 7). A gold issue, pull request or chat topic is seen when a tool call returned its GitHub URL or the id of the first message of the topic. The report gives the GitHub MCP calls, the Zulip requests, the tasks with no source call and the routes of the arm, and a run with no source call is in the failure class "tool not used".

## The vendor-JSON store

This is version 2 of the store spec (2026-12-02). The twins after Zulip (Apache Flink, GitLab; [ADR-075](../../.ai/memory/decisions/ADR-075-orgbench-org-scale-agent-benchmark.md), revision 2026-12-02) keep one store for each org. The store holds what the vendor APIs return, frozen at T. Only two kinds of readers read it: the mocks of the arm `tools`, and the converters into the ctxpipe mirror shapes. The raw pulls stay beside it, and only the freeze step and the task miner read them. Thus a leak after T can come only from the freeze step, and `store_check.py` checks its output.

### The layout

The root is `~/.cache/ctxpipe-bench/<org>/` on the agent host.

| Path | What it holds |
| --- | --- |
| `raw/` | The pulls from the origin system, in its own shape, as they are now. Only the freeze step and the miner read it. |
| `store/manifest.json` | `org`, `about`, `snapshotT`, `sites` (the web bases of `github`, `jira`, `confluence` and `mail` that the bodies use), `jira.projects`, `confluence.spaces`, `mail.lists` and `counts`. |
| `store/repos.json` | `[{fullName, url, commit, defaultBranch}]`: the last commit at or before T. |
| `store/github/<owner>/<repo>/<number>.json` | One issue or pull request: `{issue, pull, comments, reviews, review_comments, files, ctxpipe: {closedBy}}`, as GitHub REST returns each part. `pull` is null for an issue. |
| `store/jira/fields.json`, `store/jira/projects/<KEY>.json` | `GET /rest/api/2/field` and `GET /rest/api/2/project/<KEY>`. |
| `store/jira/issues/<KEY>/<KEY>-<n>.json` | `GET /rest/api/2/issue/<key>?expand=changelog` (Jira Server/DC REST v2), with `remotelinks` (`GET …/remotelink`). |
| `store/confluence/spaces/<SPACE>.json`, `store/confluence/pages/<id>.json` | Confluence Server/DC REST: the space, and each page with `body.storage`, `version`, `ancestors`, `space`, `history` and `metadata.labels`. |
| `store/mail/<list>/messages/<id>.json`, `store/mail/<list>/threads.json` | Each message in the shape of the Pony Mail `email.lua`, and the threads as Pony Mail `thread_struct` nodes. |
| `repos/<owner>/<repo>/` | The checkouts at the commits of `repos.json`. |
| `context/` | The output of `store-to-context.ts`: the context repository `ctxpipe-ai/orgbench-<org>-context` (private). |

### The required fields

| Record | Fields |
| --- | --- |
| GitHub `issue` | `id`, `number`, `title`, `body`, `state`, `state_reason`, `user {login, type}`, `labels [{name}]`, `assignees [{login}]`, `created_at`, `updated_at`, `closed_at`, `html_url`, and `pull_request {html_url}` on a pull request |
| GitHub `pull` | `id`, `number`, `state`, `merged`, `merged_at`, `draft`, `base {ref, sha}`, `head {ref, sha}`, `requested_reviewers`, `html_url` |
| GitHub comment, review, review comment, file | `id`, `user`, `body`, `created_at`; review `state`, `submitted_at`; review comment `pull_request_review_id`, `in_reply_to_id`, `path`, `line`, `original_line`; file `filename`, `status`, `previous_filename`, `additions`, `deletions` |
| Jira `fields` | `summary`, `description` (wiki markup), `issuetype`, `status {name, statusCategory}`, `resolution`, `priority`, `project`, `components`, `fixVersions`, `versions`, `labels`, `reporter`, `assignee`, `created`, `updated`, `resolutiondate`, `parent` (a sub-task), `subtasks`, `issuelinks`, `comment {comments}`, and the fields `Epic Link` and `Epic Name` (a reader finds their ids by name in `jira/fields.json`) |
| Confluence page | `id` (digits), `type`, `status`, `title` (unique in its space), `space {key, name}`, `version {number, when, by}`, `history {createdDate, createdBy}`, `ancestors [{id, title}]`, `body.storage.value`, `_links.webui` |
| Pony Mail message | `id`, `message-id`, `in-reply-to`, `references`, `subject`, `from`, `epoch`, `body` |

- A Jira key matches `^[A-Z][A-Z0-9]{0,9}-\d+$`, and a Confluence page id is digits: the ctxpipe link resolver reads only these forms.
- Jira times have the Jira form (`2026-09-30T22:30:21.527+0000`). The other times are ISO 8601 in UTC with `Z`.
- Bodies keep the vendor markup: Jira wiki markup, Confluence storage XHTML, GitHub Markdown, mail text.
- `user.type` is `User` or `Bot`. The logins are the real public logins (the CTO, 2026-12-01).

### The freeze rules

- An item created after T, and a comment, review or message after T, is not in the store.
- A Jira description and a Confluence page that changed after T are rolled back: the Jira changelog holds the old description, the state fields and the links, and Confluence keeps each version. Each other body or comment edited after T is left out: a Jira comment, a GitHub comment or review, and the body of a GitHub item (the item stays with `body: null`).
- State fields take their value at T. For GitHub, the freeze undoes the timeline events after T: labels, assignees, review requests, draft, close and reopen. A pull request merged or closed after T is open at T. Its changed files are left out when it was open at T and changed after T, because its files at T are not known.
- When GraphQL cut a list of an item (comments, reviews, review comments or files), the pull takes the full list from GitHub REST.
- The Jira `changelog` keeps only the entries at or before T. A remote link stays only when it names an item of the store.
- A translated org (GitLab) rewrites each cross-reference to the form of the target system, with the bases of `manifest.sites`.
- **The Jira scope of the Flink twin** (ADR-075): the freeze keeps each issue updated at or after 2025-03-15 at T (`--jira-since`), and each older issue that one of those issues or a GitHub item of the store links (an issue link, a sub-task, a parent, an epic link, or the key in the text). The freeze of 2026-12-02: 5,474 and 2,293, so 7,767 of the 40,606 issues. `manifest.jira.scope` holds the counts. A link to an issue outside the scope stays in its record, but the mock and the context repository do not serve that issue. `store_fidelity.py` keeps only the keys of the store in the real Jira results, and `mine_flink.py` takes no gold record outside the scope (it stops when its refs map is not of the store).

### The converters

`store-to-context.ts` writes the context repository with the renderers of the product mirrors:

| Store | Mirror | Path |
| --- | --- | --- |
| GitHub | GitHub issue and pull request mirrors, with the `sources` stamp of the repository. Open pull requests are left out, as in the product mirror. | `github/issues/…`, `github/pulls/…` |
| Jira | The Linear mirror. Components, versions, the type and the resolution become labels. A sub-task, an epic child (`Epic Link`) or an epic under an epic (the inward side of a `Hierarchy` link) gets its `parent`. Each other outward issue link becomes a relation (a Linear relation belongs to one side, and the other issue holds the inward side). Remote links become attachments. | `linear/teams/<KEY>/issues/…` |
| Confluence | The Confluence mirror. | `confluence/<SPACE>/…` |
| Mail | The Slack mirror: one channel for each list, one thread for each mail thread. The subject starts the first message, and the quoted text of a reply is left out. | `slack/channels/<name>--<id>/threads/…` |

The converters rewrite each link between sources into the form that the ctxpipe link resolver reads: a Jira browse URL to the Linear issue URL, a Confluence page URL (by id, title or path) to a `pageId` URL, and a list thread URL to the Slack permalink of the thread. A link to an item that is not in the store stays as it is.

The mocks of the arm `tools` read the store directly, so the baseline gets the vendor forms and the open pull requests.

`--refs FILE` also writes the context path of each record, keyed by its store ref: `jira:<KEY>`, `confluence:<pageId>`, `github:<owner>/<repo>#<number>`, and `mail:<list>/<id>` (each message of a thread gives the path of the thread file). The miners of both orgs write the gold as context paths through this map. Thus a gold written as a store ref and a gold written as a path name the same record. An open pull request has no path, because the mirror leaves it out.

### The mappings of a translated org (spec v2)

A translated org (GitLab) writes its records in the shapes above. The readers (the mocks, the converters and `store_check.py`) need no code for each org:

1. **Epics.** An epic is an issue of the type `Epic` in an epic project. A store can have one or more epic projects, and `jira.projects` of the manifest lists each of them: each group has its own epic numbers, so `gitlab-org&25165` becomes `EPIC-25165`, and `gitlab-org/build&17` becomes `EBUILD-17`. A translated org can name the origin of each epic project in an extra field of the manifest (for example `gitlab.epicGroups`). No reader expects one epic project or the key prefix `EPIC`. A child issue holds the key of its epic in the field `Epic Link`, and the epic holds its name in the field `Epic Name`. Each Jira site has its own ids for these fields (Apache Jira: `customfield_12311120` and `customfield_12311121`; the GitLab store: `customfield_10100` and `customfield_10101`). Each reader finds the ids by the field name in `store/jira/fields.json`, so `fields.json` must list both fields. An epic under an epic is an issue link of the type `Hierarchy`, with `inward: "is child of"` and `outward: "is parent of"`: the child holds the parent as `inwardIssue`. The converter gives the child its Linear `parent`, and it makes no relation from a `Hierarchy` link.
2. **Sub-tasks and scoped labels.** A sub-task has `parent {key}`. A scoped label becomes a Jira field: `group::x` a component, `type::x` the issue type, `priority::x` the priority, `workflow::x` the status. Each label also stays in `labels`.
3. **Merge request reviews.** An approval is a GitHub review with the state `APPROVED`, and a request for changes one with `CHANGES_REQUESTED`. A diff thread is a `COMMENTED` review with its review comments: each reply has `in_reply_to_id`, the `id` of the first comment of its thread. The GitHub mock serves the thread of each reply (REST `in_reply_to_id`, GraphQL `reviewThreads`).
4. **A merge request that names an issue.** The issue gets a Jira remote link to the URL of the GitHub pull request, as the GitHub development panel of Jira shows it. The converter writes it as a GitHub reference of the Linear issue (its front matter), as the product Linear mirror does. The knowledge plane makes link edges from the body of a file only. Thus the edge between the two comes from the text of the pull request, which names the issue: the translation rewrites `#123` of an issue to its Jira key, and the converter rewrites the key to the Linear form.
5. **Nested repository paths** become one name: `gitlab-org/charts/gitlab` becomes `gitlab-org/charts-gitlab`, in `repos.json`, in the store paths and in each rewritten link.
6. **Extra fields.** A reader ignores a field that it does not know, for example `ctxpipe.source` of a Confluence page and `gitlab` of `repos.json`.

### The store twin

`store_twin.py` serves a store to the arm `tools`, in the vendor API shapes, frozen at T. `run.py` adds `store-tools.yaml` to the trial when the twin of `arms.json` has a `store`. The twin answers on three aliases: `github-snapshot`, `atlassian-snapshot` and `lists-snapshot`.

| Service | Path | The client of the agent |
| --- | --- | --- |
| GitHub Enterprise | `/api/v3`, `/api/graphql` | The official GitHub MCP server, as for Zulip (the code of `source_twin.py`, with the records of `store/github/`). |
| Jira Server/DC REST v2 | `/jira/rest/api/2/` | The open-source Atlassian MCP server (`sooperset/mcp-atlassian` 0.24.8, pinned by its digest), read-only, with the read tools whose data the store holds: `jira_search`, `jira_get_issue`, `jira_get_project_issues`, `jira_get_all_projects`, `jira_get_project_versions`, `jira_get_project_components`, `jira_get_link_types`, `jira_search_fields`, `jira_get_user_profile` and `jira_get_issue_dates`. |
| Confluence Server/DC REST | `/confluence/rest/api/` | The same server: `confluence_search`, `confluence_get_page`, `confluence_get_page_children`, `confluence_get_space_page_tree` and `confluence_get_labels`. |
| Pony Mail (the list archive) | `/api/preferences.lua`, `/api/stats.lua`, `/api/thread.lua`, `/api/email.lua` | `curl`: no vendor MCP server exists for a mailing list. |

- **Search.** JQL and CQL take the common clauses: `=`, `!=`, `~`, `!~`, `<`, `<=`, `>`, `>=`, `IN`, `NOT IN`, `IS EMPTY`, `AND`, `OR`, `NOT`, parentheses and `ORDER BY`. JQL knows the fields of the store (project, key, status, resolution, priority, type, component, fixVersion, affectedVersion, labels, assignee, reporter, creator, parent, the epic link, created, updated, resolved, and the text fields) and the functions `linkedIssues()`, `releasedVersions()`, `unreleasedVersions()`, `now()` and `startOfDay()` and its kin. CQL knows space, type, title, label, ancestor, parent, creator, contributor, created and lastmodified. A text clause (`text ~`, `summary ~`, `title ~`) gives the AND of the stemmed words, with phrases, a `*` suffix, `OR` and `NOT`; CQL `siteSearch ~` gives the OR of the words. Without an `ORDER BY`, a query with text is in best-match order (BM25), as the real servers do; otherwise Jira is in key order, newest first, and Confluence in the order of the last change. An unknown field gets the HTTP 400 of the real server. Search results of Confluence mark the hits with `@@@hl@@@`, as Confluence does. A Pony Mail search (`q`) gives the AND of the stemmed words over the subject, the body and the sender.
- **Now is T.** A relative date (`-2w`, `startOfDay()`, Pony Mail `d=lte=3M`) counts back from T.
- **Not served:** agile boards and sprints, service desks, worklogs, attachments, page comments, older page versions, and writes. Such a request gets an empty list, a 404 or a 403 with the reason.
- **The record** of a run holds the requests of the twin for each service (`github`, `jira`, `confluence`, `mail`). The MCP calls of the GitHub and Atlassian servers are its `mcpCalls`, and the list archive requests count as source calls.
- **Fidelity.** `store_fidelity.py` sends 20 searches to each real API (the items before T, in the pull window) and to the twin, and reports the overlap of the top 10 and the ratio of the totals.

  The replay of the Flink twin on 2026-12-02 (the Jira row is of the store with the Jira scope): the overlap of the top 10 of each search. A search with fewer than 10 real results counts the share of its real results. The mean ratio of the totals (twin to real) is 1.55 for Jira, 1.12 for Confluence, 3.58 for mail and 1.08 for GitHub.

  | Search | Jira | Confluence | Mail | GitHub |
  | --- | --- | --- | --- | --- |
  | `minicluster` | 0.80 | 0.89 | 1.00 | 0.30 |
  | `java 21` | 0.40 | 0.30 | 0.90 | 0.20 |
  | `checkpoint timeout` | 0.60 | 0.50 | 0.90 | 0.10 |
  | `autoscaler` | 0.70 | 0.78 | 0.90 | 1.00 |
  | `adaptive scheduler` | 0.90 | 0.50 | 1.00 | 0.10 |
  | `materialized table` | 0.80 | 0.90 | 0.80 | 0.00 |
  | `variant` | 0.70 | 0.70 | 0.80 | 0.40 |
  | `python udf` | 0.60 | 0.80 | 1.00 | 0.70 |
  | `forst` | 0.80 | 1.00 | 1.00 | 0.50 |
  | `kafka source` | 0.80 | 0.60 | 0.90 | 0.50 |
  | `watermark alignment` | 0.90 | 0.50 | 0.70 | 0.60 |
  | `savepoint` | 0.50 | 0.80 | 1.00 | 0.20 |
  | `deduplicate` | 1.00 | 0.70 | 0.20 | 0.40 |
  | `process table function` | 0.50 | 0.50 | 0.70 | 0.20 |
  | `operator coordinator` | 0.30 | 0.70 | 0.90 | 1.00 |
  | `snapshot splitter` | 0.50 | 0.10 | 1.00 | no real result |
  | `jdbc` | 0.60 | 0.90 | 1.00 | 0.70 |
  | `release 2.2` | 0.40 | 0.40 | 1.00 | 0.20 |
  | `artifact fetch` | 0.80 | 0.90 | 0.50 | 1.00 |
  | `async state` | 0.70 | 0.20 | 1.00 | 0.20 |
  | Mean | 0.665 | 0.633 | 0.860 | 0.437 |

## The arm tools-rovo

The arm `tools` reads Jira and Confluence through the open-source Atlassian MCP server over the twin. Most teams on Atlassian Cloud use Atlassian's hosted Rovo MCP server instead. It has a semantic `search` over Jira and Confluence, and Teamwork Graph tools that give the linked context of an item. No mock can copy their ranking ([CTX-2075](https://linear.app/ctxpipe/issue/CTX-2075)). The arm `tools-rovo` is the arm `tools` with one change. Jira and Confluence are a real Cloud site with the Jira issues and the Confluence pages of the store. The agent reads them through the hosted server (`rovo` of the arm in `arms.json`). GitHub and the list archive stay on the twin, and the preamble has the same words as the preamble of the arm `tools`.

- **The token stays in the MCP proxy.** The agent gets the MCP server `atlassian` at `http://ctxpipe-mcp-proxy/mcp` (`mcp-proxy.yaml`). The proxy adds the Basic header of a scoped API token with read scopes only, and it forwards only to the hosted server. `run.py` reads the token from the env file (`--rovo-env`, default `~/.config/ctxpipe-bench/rovo.env`, mode 600), never from the environment, and gives it only to the Compose project of the trial. The egress allowlist of the agent holds the proxy, never an Atlassian host.
- **The tools of a Cloud team.** The proxy allows each tool (`*`), so the agent gets the tool list of the server. That list has the primary tools (26 on 2026-12-11), and `discover` with `executeRead` for the others.
- **Read scopes only, with a proof.** The tool list also has the write tools. The token has read scopes only, so the server refuses each write. The refusal is a tool error inside an HTTP 200 answer: `isError`, with `statusCode` 403 and "Insufficient scopes" in its text. `rovo_load.py probe` tries one Confluence write and one Jira write, each on a record that does not exist (space 0, issue FLINK-0). `run.py` runs the arm only when the server refused both (`writeRefused` in `site.json`). The proof holds a SHA-256 fingerprint of the token and the URL of the server, so a new token or another server needs a new probe.
- **The bench site only.** A tool of the server takes the cloud id of a site. The token must reach the bench site alone. The probe records the sites of the token (`tokenSites` in `site.json`). `run.py` runs the arm only when that list holds the bench site and no other site. A scoped token gets the sites that a person grants to it. The proxy keeps each tool call on the bench site as a second layer (`MCP_PROXY_SITES`: its cloud id and host):
  - Each site host, each cloud id and each UUID in the arguments must name that site, also in a string that holds JSON. The UUID of an account id is not a site. Else the agent gets the error text of the server for a site that the token does not reach, and no call goes out. The text does not name the bench site.
  - A call with no cloud id goes to the server as the agent sent it, so the agent gets the error of the server, as a Cloud team does.
  - Each answer loses the list items that name another site by a host or by the cloud id of an ARI. An answer that still names another site, in any part, becomes a tool error. `filteredAnswers` in the counts of the proxy counts these answers. An answer that the proxy cannot read gets an error, not the answer.
  - Only the JSON-RPC methods of tools go to the server: `initialize`, `ping`, `tools/list`, `tools/call` and notifications. The proxy refuses the GET stream of the server. Thus no resource and no prompt of the server passes the site rule.
- **No person of the site.** The import account wrote each comment and page of the load. The existing pages have their own authors. `check` saves the account id, the name and the visible email of each person of the site (`people` in `site.json`, local only). `run.py` gives them and the email of the env file to the proxy (`MCP_PROXY_REDACT`, never in the job config). It runs the arm only when `people` holds the import account. In each tool answer, the proxy puts "a user of the site" in place of each of them and of each avatar URL (`redactedAnswers`).
- **No write, and not the account.** The proxy refuses each tool of `rovoDenyTools` of the arm in `arms.json` with a tool error. These are the write tools of the server and `atlassianUserInfo`. `atlassianUserInfo` would give the name and the email of the account of the token to the model. The agent still sees the whole tool list. With `*`, the proxy also refuses each tool that the server did not list before the first tool call. Thus a new write tool cannot pass by its name. The token with read scopes only is the second layer.
- **A clean load.** `run.py` runs the arm only after a `jira-after` check with no problem (`loadProblems` in `site.json`). For example, an issue that is not in the store would be search noise.
- **A ready index.** `run.py` runs the arm only when the search of the probe found the known page by its title and the known issue by its key (`searchReady` in `site.json`). Before the index is ready, the arm would score too low. Rovo search orders the Jira hits by recency, so an older issue can be missing from the first 30 hits of its summary. Thus the probe searches the key, and it accepts only a result that links the issue.
- **No Atlassian data of the twin.** The twin of the arm mounts a view of the store with only `github/`, `mail/` and `manifest.json` (hard links, `store-views/github-mail` beside the store), so it answers 404 under `/jira` and `/confluence`. `rovo-tools.yaml` gives the open-source server a profile, so it does not start.
- **No cache.** The hosted server can change, as production can, so the arm never uses the cache.
- **Flink dev tasks only.** The agent sends its search queries to an outside server. Thus `run.py` refuses the arm with a tier that is not of the dev split, such as holdout or release. The Cloud site holds the Flink store only. Thus `run.py` also refuses the arm with another twin or another task folder.
- **Other content of the site.** The token reads the whole site. `run.py` refuses a site with other content, unless `check` ran with `--allow-other-content` (`allowOtherContent` in `site.json`).
- **The record.** The proxy counts the HTTP status of each answer of the server (`proxy`). `toolCalls` counts the tools by name. `innerToolCalls` counts the tools that the agent ran by name through `executeRead`. A 401, 403 or 429 refuses the run (`refused`, no score), as in the CTX arm. A refused write is a tool error, not an HTTP 403. A run with no 2xx answer of the server and no Atlassian call is refused too. A call of the GitHub twin does not count. A 5xx, a timeout or a tool error of the hosted server is the vendor's, as a Cloud team gets it. The record keeps it, but it is no own-service error.
- **The citations.** Cloud gives each page a new id. Before the judge, the recorder gives the answer the Apache form of each record of the site (`vendor_citations` of `rovo_load.py`): a Cloud page URL or page ARI becomes the cwiki URL of its page id in the store, and an issue URL or ARI the Apache Jira URL. Thus the grader and the judge read it as an answer of the arm `tools`, and the judge does not see the site.

### The load of the site

`rovo_load.py` loads the site from the store and checks it, step by step. Each step can run again and skips what is done. The state of the load is in `site.json` of the folder `rovo` of the twin (`~/.cache/ctxpipe-bench/flink/rovo`): the site, the Cloud id of each page, the issue ids and the tool names of the server. It names the site, so it stays in the cache, never in git.

```sh
python3 rovo_load.py plan        # the counts, the sizes and the records after T (no credentials)
python3 rovo_load.py check       # the account and its time zone; the other content of the site (it stops on other content without --allow-other-content)
python3 rovo_load.py jira-setup  # the project, with the issue types, the classic workflow, the priorities, the resolutions, the link types, the versions and the components of Apache Jira
python3 rovo_load.py confluence  # the space and the pages, each parent before its children, with their labels
python3 rovo_load.py jira-csv    # the CSV files of the admin import, after the pages (no network)
#   Jira settings > System > External System Import > CSV, for each file in turn (jira-import.md)
python3 rovo_load.py jira-after  # the check of each issue, the issue links and the remote links
python3 rovo_load.py probe       # the tools of the server; two writes are refused; its search finds a known page and a known issue
```

- **The cutoff.** Each Flink task has the snapshot T (2026-09-15), and the store is frozen at T, so one site with the store serves each task. `plan` counts the records after T (0).
- **The keys.** Only the admin CSV import of Jira keeps the key of an issue and sets its creation and resolution times, and the time of each comment. The REST API cannot. A sub-task names its parent by the row id, so a parent and its sub-tasks are in one file.
- **The people.** Cloud has no account for a person of the store, and the importer would make one for each name. Thus the text holds the names: `Reporter:` and `Assignee:` start a description, `Author:` starts a comment, and a page starts with its author, its last editor and their times on the Apache wiki.
- **The links.** A link to a record of the store becomes a link of the site. This applies to a Jira browse URL, a cwiki page URL and a Jira macro. A cwiki page URL gets the Cloud id of its page, so the load puts the pages on the site first. A Jira macro then shows the issue of the site. A real team that moves to Cloud has such links. The Teamwork Graph reads them as edges.
- **The fidelity gaps.** `plan.json` counts each case.
  - Cloud has no changelog of an issue (the twin serves it).
  - The `updated` time of each issue is the time of the load. The CSV file has a "Date Modified" column, but the import of Jira Cloud does not keep it, and each issue link or remote link changes the time again. JQL on `updated` thus finds no old change.
  - A sub-task whose parent is not in the store becomes a Task. The import refuses a sub-task with no parent, so the 3 such sub-tasks of the Flink store become Tasks too. An issue of another type with a parent keeps its type, without the parent: only a sub-task can have a parent in the classic project. The text of each names the parent, or says that it has no parent.
  - A link to an issue outside the store cannot exist.
  - A description, an environment or a comment above 30,000 characters goes on in more comments.
  - The site has no attachment. The store has no attachment file either: an issue lists the names of its files (`attachment`), which the twin serves and the site does not.
  - Epic Link and Epic Name are not loaded: no issue of the Flink store has a value (`epicFields`).
  - A page has the creation time of the load.
  - "Now" of the site is the real date, not T, so a relative date in JQL counts from today.
  - The CSV file gives local times with no offset. At the end of daylight saving, one hour comes twice, and the import reads a time in it as the second one. Thus the import moves such a time by one hour: 1 creation time and 1 comment time of the Flink store. `jira-after` allows that shift and counts the issues (`repeatedHourIssues` in `site.json`).
  - Other content of the site is search noise (`otherContent` of `site.json`).
  - A write gets the error text of the proxy ("This bench does not run the tool"), not the "Insufficient scopes" of the server.
  - A call that names another site in an argument other than `cloudId` (for example a page URL) gets the error text of the server for a wrong cloud id. The server can answer such a call with another text.
  - Rovo search orders the Jira hits by recency, newest first. A search with many Jira hits can thus miss an older issue.
  - The agent cannot read the account of the token (`atlassianUserInfo`), and it sees no person of the site: who wrote a comment or a page on the site is "a user of the site". The agent of a Cloud team sees them. The Apache authors stay, because the load puts them in the text.
  - 2 loaded records name another company's Atlassian site. The answer filter of the proxy can drop them from a list, or replace a text answer that holds them (`filteredAnswers`).

### The credits

Rovo `search` and the Teamwork Graph tools use Rovo credits of the organization. No API gives the credits of a run: the admin page (admin.atlassian.com > Usage) shows them. Thus a person reads the credits used before and after the smoke run. Scale the credits of the smoke run to the runs of the full run. Stop when the full run would need more than 2,000 credits, and report the estimate. `run.py` also counts these calls. The tools are `rovoCreditTools` of the arm, and the limit is `rovoCreditCalls` (200). The proxy of each run counts each tool that it forwards by name, also the inner tool of `executeRead` (`toolNames` of its `calls.json`). Thus a call from Bash and a run that has no record count too. When all the runs of the arm in the run folder called these tools more than 200 times, `run.py` stops the batch with exit code 6 and prints the count. It also refuses to start a folder that is already above the limit (exit code 6). At up to 10 credits a call, 200 calls are 2,000 credits. The record keeps the Atlassian tools of each run by name (`toolCalls`, `innerToolCalls`), so the report can show the credits of each tool.

### The dry run

The dry run tests the path of the arm with a stub of the hosted server: the proxy, the egress, the record and the citations. It makes no Atlassian call and needs no token. `rovo_stub.py` writes a stub site (`site.json`, and `stub.env` with a stub token) and serves two pages of the store and the issue FLINK-25421. It refuses the two writes of the probe for the scopes.

```sh
python3 rovo_stub.py 18975 ~/.cache/ctxpipe-bench/flink/rovo-stub &
python3 rovo_load.py probe --out ~/.cache/ctxpipe-bench/flink/rovo-stub --env ~/.cache/ctxpipe-bench/flink/rovo-stub/stub.env --url http://127.0.0.1:18975/v2/mcp
python3 run.py --twin flink-v1 --arms tools-rovo --models sonnet --trials 1 --tasks flink-t5-jira-flink-40708 --cap-usd 2 \
  --rovo-site ~/.cache/ctxpipe-bench/flink/rovo-stub --rovo-env ~/.cache/ctxpipe-bench/flink/rovo-stub/stub.env \
  --rovo-url http://host.docker.internal:18975/v2/mcp --out ~/.cache/ctxpipe-bench/runs/rovo-dry
```

A container of the trial reaches the stub at host.docker.internal, and the host at 127.0.0.1. Thus `run.py` reads the two names as one server when it checks the proof. A good dry run has a valid record with a score, `mcp__atlassian__` calls in `toolCalls`, and a Basic header on each request in `requests.jsonl`.

## The CTX arm

### The bench key stays in the MCP proxy

`ctxpipe-mcp-proxy` is a small Python proxy in a pinned image, in the Compose project of the trial (`mcp-proxy.yaml`). Each trial has its own proxy, so its limits apply to one run. It has these properties:

- `run.py` gives the bench key (`CTXPIPE_API_KEY`, a read-scope key of the bench org, ADR-075 decision 14) only to the Compose project of the trial. The proxy adds it as `x-api-key`. Claude Code gets the URL of the proxy and no header. It removes each credential and cookie that the client sends, and each `set-cookie` of the server. Thus the agent container has no key, and a transcript cannot show it.
- It adds the conversation id of the run (`x-ctxpipe-conversation-id`). The recorder joins the server spans by that id.
- It forwards only the path `/mcp` (exactly) to `--mcp-url` (default `https://app.ctxpipe.ai/mcp`). Each other path, also an encoded path such as `/api/x%2F..%2F..%2Fmcp`, gets 404.
- Only the tools of `mcpTools` in `arms.json`: `list_workspaces`, `search_knowledge`, `search_code`, `find_symbol`, `get_related`, `follow_links`, `read_file`, `list_files`. A build exposes one of `get_related` and `follow_links` (a newer build has `follow_links` in place of `get_related`). Production has codesearch, so `search_code` and `find_symbol` are allowed. The agent can send a request with Bash, so the proxy refuses each other tool (403).
- At most `maxToolCalls` (120) tool calls in a run. The next tool call gets 429 from the proxy.
- One JSON-RPC message in each request: a batch gets 400. The body is at most 64 KiB.
- It removes the tracing headers of the client (`traceparent`, `tracestate`, `baggage`), so that a client cannot stop the sampling of the server spans.
- It writes `mcp/<run>/calls.json`: the forwarded tool calls, the tool calls that the server answered with 2xx, the HTTP status of each response of the server, the timeouts (300 s) and the connection errors, and the refused calls.

### The CTX arm reads only the knowledge plane (decision D5)

Decision D5 allows only the knowledge plane (ClickHouse and Jev) in the CTX arm. The bench Workspace is ready on the plane, so `get_related` reads the plane graph (ClickHouse and Jev). The CTX arm allows each tool of the list: the backend enforces D5, not the removal of a tool. `search_code` and `find_symbol` read codesearch (Zoekt and SCIP). Since [CTX-1713](https://linear.app/ctxpipe/issue/CTX-1713) (release 4.0.0), the backend has no other knowledge reader: a Workspace that is not ready on the plane gives `workspace_not_ready`, with no fallback.

The recorder reads the server spans of each CTX run from HyperDX (`DeploymentEnvironment` of `--telemetry-env`, default `production`): the traces whose `mcp.tool` span has the conversation id of the run. For the environment `local-bench`, it reads the same spans from the span files of the bench stack (`~/.cache/ctxpipe-bench/stack/otel/`), not from HyperDX. A CTX run is valid only when the traces have one `mcp.tool` span for each tool call that the server answered with 2xx, less the calls that the MCP SDK refused for bad arguments (those calls have no span). A call that failed with a 5xx or a timeout is an own-service error, not a missing span.

The analyzer leaves out an invalid run, and lists it with its reasons. The record also holds `clickhouseSpans` and `jevCalls`, which show that the plane answered. The recorder waits up to five minutes for the spans of the run, because the backend exports spans in batches.

## The model key stays in the model gateway

The agent can run Bash, and text in the corpus can tell it to send model requests. Thus the agent container never gets the model key, and it cannot reach the model host. `ctxpipe-model-gateway` is a small Python proxy in a pinned image, in the Compose project of the trial (`model-gateway.yaml`), in each arm. It has these properties:

- `run.py` gives the model key only to the Compose project of the trial (`MODEL_GATEWAY_KEY`). Claude Code gets `ANTHROPIC_BASE_URL=http://ctxpipe-model-gateway` and a dummy token. The egress allowlist holds the gateway, never the model host.
- It forwards only `POST /v1/messages` (the exact target, also with `?beta=true`), and only for the model of the run. It adds the key. Each other path gets 404, and another model gets 403.
- It allows only tokens: only the body fields and the beta features that the pinned Claude Code sends, and no server tool (web search, code execution), document block (PDF), image from a URL, one-hour cache write or compaction edit (403). It removes each other `anthropic-beta` value. Thus the model host cannot fetch a URL for the agent, and each cost of a request is a cost of its tokens.
- Before it forwards a request, it reserves the cost of the request: the prompt tokens of the last answer of the run, and each byte that the body grew by since then as one input token (a token is at least one byte; before the first answer, each byte of the body), 5,000 tokens for each image, and `max_tokens` at the output price. The input tokens up to the largest cached prefix of an answer of the run (`cache_read_input_tokens` + `cache_creation_input_tokens`) cost the cache-read price, and the other input tokens the highest input price (a cache write). Claude Code sends its cached prefix again in each request, so a long run does not reserve the cache-write price for its full body (with that reserve, a body of about 220 KB refused a run that had spent $0.30 of its $1 cap). It sets `max_tokens` to at most 16,000. When the spend of the run and the reserve are more than the cap of the run (`runCapUsd`), it refuses the request with 402. A run that the gateway stops is a valid run that fails the task, not an infrastructure error. It sends one request at a time.
- After the response, it reads the `usage` of the response (also a streamed response), and charges it at the list price of the model (`pricesUsdPerMTok` in `arms.json`, with the long-context price of Haiku above 100,000 tokens). When the client goes before the end, it reads the response to the end. When a response of 200 has no full usage, it charges the worst cost (all input tokens at the highest input price). An error response with no usage costs nothing. Only a request that misses its cached prefix can cost more than its reserve, and after the request that goes over the cap, the gateway refuses each request. Thus the spend of a run goes over its cap by at most the cost of one answer.
- It sends each Claude request only to Anthropic: it adds `provider: {"order": ["anthropic"], "allow_fallbacks": false}` to the body. A client cannot send its own `provider` (403). See [Claude calls use the BYOK key](#claude-calls-use-the-byok-key).
- It writes the spend of the run to `gateway/<run>/spend.json` in the run folder, with the OpenRouter generation id of each answer (`X-Generation-Id`). The recorder uses that total as the agent spend, because it also counts a model request that did not come from Claude Code.

## Claude calls use the BYOK key

The CTO requires that each Claude call of OrgBench uses the Anthropic key of the account in OpenRouter (BYOK). With no provider preference, OpenRouter spreads Claude over Anthropic, Amazon Bedrock and Google Vertex, and only Anthropic uses that key. The BYOK key of the account is exclusive ("never use any other provider or key for this key's models"): OpenRouter refuses a Claude request that has no Anthropic route (404, "an exclusive provider key covers these models").

- **The agent.** The model gateway sends each Claude request only to Anthropic (above). OpenRouter accepts the field on its Anthropic-compatible endpoint `/api/v1/messages`: a Haiku request of 2026-11-29 answered with `provider: "Anthropic"` and `usage.is_byok: true`, and its generation record (`GET /api/v1/generation?id=…`) has `provider_name: "Anthropic"` and `is_byok: true`. A request that forces Vertex fails with the 404 above.
- **The check of each run.** After each run, `run.py` reads the generation record of each generation id of the gateway, and stops the batch (exit code 4) when a Claude generation did not come from Anthropic with `is_byok: true`, or when an answer of the gateway had no generation id. A generation with no record after two minutes makes its run invalid until a record shows the BYOK key: the next invocation of the same folder reads the record again (`reread`), and counts the run when it shows the key. An invocation that ends with such a run stops with exit code 4, so that it does not look finished. The record of the run has the result (`byok`: the count of generations, the count read, and each failure), and a run with a failure is invalid, so no report counts it. The message names the run and the failures. A run folder with such a run cannot go on: `run.py` refuses it, so start a new folder after the fix. It replaces the check of the `byok_usage` counter of the key, which lags and counts the whole key.
- **The host steps.** The drafter, the panel, the probe and the judge (`taskset.ts`, and the panels of `apps/backend/evals/knowledge`) call Claude through `askJson` (`apps/backend/evals/knowledge/chat.ts`). The judge of a run calls it through `src/openrouter.ts`, with the same rules. A Claude call goes only to Anthropic (`order: ["anthropic"]`, `allow_fallbacks: false`, `data_collection: "deny"`: the route of the gateway), and `askJson` fails a Claude answer whose `provider` is not `Anthropic` or whose `usage.is_byok` is not true. OpenRouter lists no ZDR endpoint of Anthropic, so a Claude call has no `zdr` filter. Each other model keeps the provider block of ADR-070, with the allowlist of production. A judgment that fails this way exits with code 4 (`src/judge-cli.ts`), and the recorder marks the run, so it stops the batch too. [ADR-070](../../.ai/memory/decisions/ADR-070-model-calls-go-only-to-trusted-providers.md) has this exception. The allowlist of production does not change.

**A direct Anthropic key.** An outside user can set `ANTHROPIC_API_KEY` in place of `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` (the CTO, 2026-12-12). The model gateway then sends the requests to `https://api.anthropic.com` with that key, with the same reserve and the same cap. The Claude judge uses the key too, and `OPENROUTER_API_KEY` is the key of the two other judges. There is no BYOK record to check, so `byok` of the run is null and `modelHost` is `anthropic`. `run.py` stops when both kinds of key are set, and the cache keeps the runs of the two routes apart. Our own runs use OpenRouter.

## The environment of Harbor

`run.py` does not give Harbor a copy of the host environment. It gives only `PATH`, `HOME`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, the values of the two sidecars (`MODEL_GATEWAY_*`, and `MCP_PROXY_*` with the bench key in a CTX run), the dummy token of Claude Code, `HARBOR_TELEMETRY=0`, and `PYTHON_DOTENV_DISABLED=1`. The last one is necessary: litellm, a dependency of Harbor, loads the first `.env` file above the working folder when Harbor starts (in a worktree, that can be the `.env` of the main checkout). Before the first run, `run.py` checks that `docker compose version` works with those values.

## Set up

1. Install the packages of the checkout (`pnpm install`) and `uv`. The CLI makes the Python environment `~/.cache/ctxpipe-bench/venv` from `requirements.txt`, with its hashes.
2. Use a Docker that shares your home folder (Colima shares only the home folder): the run folder and the corpus are bind mounts.
3. Get the keys. The model key is the key of `factory eval`: `MODEL_PROVIDER_API_KEY`, or the login keychain item `factory-model-provider` (an OpenRouter key; `ANTHROPIC_BASE_URL=https://openrouter.ai/api`). The bench key is the read-scope key of the production bench org. For a run against production, the HyperDX values are the three variables of an agent host ([USING.md](../../ops/observability/USING.md#agent-hosts)). Put them in the environment of `run.py` from a file or the keychain, not on the command line.
4. Keep the run folders, the corpus and the cache in `~/.cache/ctxpipe-bench/`, not in `/tmp` (a restart clears it).

## Run

```sh
ANTHROPIC_BASE_URL=https://openrouter.ai/api ANTHROPIC_AUTH_TOKEN=… CTXPIPE_API_KEY=… HYPERDX_…=… \
  ~/.cache/ctxpipe-bench/venv/bin/python packages/orgbench/runner/run.py --out ~/.cache/ctxpipe-bench/runs/RUN \
  [--tier smoke|dev|holdout|release] [--twin zulip-v2] [--tasks-dir packages/orgbench/tasks/zulip-v2] [--tasks a,b] \
  [--arms tools,b1plus,ctx,oracle] [--models haiku] [--trials 2] [--repos 50] [--cap-usd 2]
~/.cache/ctxpipe-bench/venv/bin/python packages/orgbench/runner/analyze.py ~/.cache/ctxpipe-bench/runs/RUN [--pass-at 1.0] [--l0-win]
```

- Each run is one Harbor job with the stock `claude-code` agent at a pinned Claude Code version, with `--max-turns` and `--max-budget-usd` (the cap of the run in `arms.json`). `run.py` writes the report at the end; `analyze.py` writes it again, for example with another pass threshold.
- Before each run, `run.py` adds the cap of the run and the server reserve of the arm to the spend so far. When the sum is more than `--cap-usd`, it stops with exit code 3. The server calls of a CTX run (a query embedding and about two Jev calls for each search) have no dollar cap of their own: the proxy limits their count, and the CTX reserve ($0.12) is an estimate. The recorded server spend (`gen_ai.usage.cost` of the spans of the run) counts in the spend.
- A run with an infrastructure error (a harness crash, no result event, no reward, or a model API error) runs again, at most three attempts. It is not valid, and it costs what the gateway measured: $0 when the gateway did not start. An error of the arm's own service (a 5xx or a timeout of the MCP server, or a tool error `internal`, `too_many_requests`, `judge_unavailable` or `workspace_not_ready`) does not run again: the run fails with score 0 (ADR-075 decision 7). A run that stops at its turn, time or dollar limit (a result `error_max_*`, a request that the gateway refused, or the agent timeout of Harbor) does not run again and fails the task; with no reward, its score is 0.
- A run that the MCP server refused is invalid (`errorClass: "refused"`, no score), and it runs again at the next invocation. The server refused the run when it answered a request with 401, 403 or 429 (the bench key is not accepted, or it is at a rate limit), or when the proxy could not reach the server and the agent made no MCP call. Such a run measures the key, not the build: the agent has no ctxpipe tool, and its answer is not a result of the product. A 5xx, a tool error and a timeout after the session started stay own-service errors of the build. When the server of one build refused five of its runs in a row, `run.py` stops the batch (exit code 5) and prints the cause.
- Before and after each CTX run, `run.py` reads the snapshot that the Workspace serves (`list_files` of the root, field `served`) into `snapshot` of the record. Thus a run with no tool result also names its snapshot.
- Before each run, `run.py` writes its reserve to `gateway/<run>/reserve.txt`, and the cap of the run in the gateway to `cap.txt`. A run with no record (an invocation that stopped during the run) counts its reserve in the spend of the next invocation, less the part of its own cap that the gateway did not spend (`spend.json`).
- **The cache.** A baseline arm (an arm with no ctxpipe MCP: `tools`, `b1plus`, `oracle`) reuses a record from `~/.cache/ctxpipe-bench/cache/` when the key is the same: a hash of the task folder, the snapshot (the plan, the context repo SHA and the repository count), the harness (the Harbor and Claude Code versions, the turn limit, the hash of `egress-sidecar.yaml`), the model with its prices and cap, the arm config with its preamble, and the trial. The key of the arm `tools` also holds the hash of `source_twin.py` and `source-tools.yaml` (the twin and the pin of the GitHub MCP server). A cached record has `cached: true`, and its cost does not count in the spend of the new invocation. The CTX arm never uses the cache, because production can change.
- **A generation** runs candidate builds against the kept build on the bench stack (see [Generations](#generations)).
- **Agents at a time.** `--concurrency` (at most 8; default 4 in a generation, else 1) runs that many runs at a time. More than 4 agents need one key for each agent (below). The cap counts the reserve of each run in flight, so the spend stays below `--cap-usd`. A run that runs again after an infrastructure error keeps its agent slot. `--run-cap-usd` and `--server-reserve-usd` can lower the cap of a run in the gateway and the server reserve of a CTX run, never raise them: with four agents, a small `--cap-usd` (a dry run) admits more runs at a time. A low run cap stops a run early: the gateway reserves `max_tokens` of output and the uncached input of each request. With more than one agent, the Harbor output of each run goes to `logs/<run>.log`.
- **The BYOK check.** Each run with a Claude model checks its generations (see [Claude calls use the BYOK key](#claude-calls-use-the-byok-key)).

## Tiers

`--tier smoke|dev|holdout|release` takes the tasks of the splits of the tier in `tiers.json`, with its arms, models, trials and spend cap (plan §5.1). `--tasks` narrows the set to tasks of the tier. `--cap-usd` can lower the cap of the tier, never raise it. A tier can also set the cap of each run in the model gateway (`runCapUsd`) and the reserve of each CTX run (`serverReserveUsd`). A run with no tier takes the dev tasks, the arms `tools,b1plus,ctx,oracle`, Haiku and a cap of $2. `run.py --tier <tier>` is the entry command of a campaign; the factory does not wrap it yet.

| Tier | Tasks | Use |
| --- | --- | --- |
| `smoke` | A fixed subset of about 20 dev tasks, CTX with Haiku only, 1 trial, cap $3 | A breakage check of the tool surface (see [The smoke check](#the-smoke-check)) |
| `dev` | The dev split | Find large wins; read the failure classes |
| `holdout` | The holdout split; the report gives aggregates only | The non-inferiority guard |
| `release` | Each split, also `sealed`; aggregates only | Claims and publication |
| `t5-pilot` | The fixed list of the T5 pilot (dev tasks), the arm tools, B1+ and CTX with Sonnet, 2 trials, cap $15 | Measure the trial σ and τ of T5 before the full 60 tasks (CTX-1865) |
| `headroom` | The multi-source dev tasks, the arms `checkout` and ORACLE with Sonnet, 2 trials (ORACLE 1), cap $12 | The headroom check: keep a multi-source question only when the ORACLE score is 0.2 or more above the mean `checkout` score. `dataset.json` records the headroom of each task (`headroom`, with the scores and the run folder in `headroomRun`). The run of 2026-12-02 kept 9 of 9 dev tasks (headroom 0.78 to 0.96): with the checkout only, the agent writes `NO ANSWER` or cites only code |
| `multi-source` | The multi-source dev tasks that pass the headroom check, the arms `checkout`, `tools` and `ctx` with Sonnet, 3 trials, cap $40 | The comparison of ctxpipe with the repo + tools baseline and the floor (Step 21 and after). Run it with `--kept REF`: the CTX arm then reads that build on the bench stack, and the other arms run live |

A tier with a list `tasks` takes those tasks, not the tasks of its splits.

The smoke list is `tasks` of the tier `smoke`. While it is `null`, the smoke tier takes the first 20 dev tasks by id: a placeholder until the first baseline exists. Then `python packages/orgbench/runner/tiers.py pick-smoke <baseline run folder>` prints the dev tasks whose CTX score is in the 30–70% band, nearest to 50% first, for the list. A claims task (T3, T4) is not in the list, because its reward needs the judge panel, which the smoke tier does not have. The tier sizes come from the variance of the first baseline (plan §5.1).

A tier with `aggregateOnly` (holdout, release) gives no result of a task: `report.json` has no task list, no runs table, and no per-task delta or stratum, and `run.py` prints no score of a run (plan §5.5).

## The bench stack

The CTX arm of a smoke run or of a candidate must read the tools of a checkout, and production serves the tools of `main`. The bench stack is the local stack for it, one for each host. `stack.sh` runs it:

```sh
apps/backend/evals/bench/stack.sh up [TWIN] [--reindex]  # once: the stores, the hydrate of TWIN (default zulip-v2, as run.py), the code index, the org key
apps/backend/evals/bench/stack.sh status [TWIN]           # exit 0 when the stack is up, serves TWIN and has its repositories indexed
apps/backend/evals/bench/stack.sh backend start CHECKOUT [--name NAME --port PORT] [--twin TWIN]  # the backend of CHECKOUT on the knowledge plane of its projection
apps/backend/evals/bench/stack.sh plane CHECKOUT          # the knowledge plane of the projection of CHECKOUT
apps/backend/evals/bench/stack.sh backend stop [--name NAME]
apps/backend/evals/bench/stack.sh checkout REF            # a checkout of the commit of REF with its packages; prints its folder
apps/backend/evals/bench/stack.sh keys TWIN               # the personal agent keys of TWIN, separated by commas (CTXPIPE_API_KEY of run.py)
apps/backend/evals/bench/stack.sh down                    # the volumes stay
```

Three variables change the stack for the org of a user (`org.py` sets them):

- `ORGBENCH_HOST`: the address of the stores and of the backend on this host (default `127.0.0.1`). With a Linux Docker engine, a container does not reach the loopback address of the host, so `org.py` gives the address of the Docker bridge.
- `ORGBENCH_HYDRATE_CAP_USD`: the spend cap of a hydrate (default 6).
- `ORGBENCH_GITHUB_TOKEN`: the token that clones the private repositories of the org for the code index.

On a host with no `security` command (Linux), the keys that the stack makes are files with mode 600 in `~/.config/orgbench/`, not items of the login keychain.

- **The twin of another org.** The org of the default twin (Zulip) has the databases `ctxpipe`, the codesearch of the project `ctxpipe-bench`, the state keys of the stack and the keychain item `orgbench-local-api-key`. A twin of another org (Flink) has its own parts, so that it does not touch the default twin. In these names, `<org>` is `ctxOrg` less `orgbench-` (`flink`):
  - its Postgres and ClickHouse databases `twin_<org>`;
  - its planes `plane_<org>_<id>` (for example `plane_flink_17_d2645fac7`), made from those databases;
  - its codesearch: the service `codesearch-twin` of `stack.yaml` in the Compose project `ctxpipe-bench-<org>`, with one data volume on `/data` (as in production: the checkout sandbox of ADR-079 cannot remove a mount point) and the data token of the stack (`CODESEARCH_DATA_TOKEN`, made once in the state folder), on the port `codesearchPort` of its twin in `arms.json` (Flink: 7690). It reads `twin_<org>` through the host port of Postgres. It runs the image `codesearchImage` of its twin, else the image of the bench codesearch. Build that image in a checkout of the commit that its tag names (the `codesearchImage` of each twin in `arms.json`: a `main` with the checkout sandbox of ADR-079: each indexer runs with no network, so Maven cannot fetch its plugins and a Maven repository gets no Java symbols, as in production). It has the memory and CPU limits of hosted production: 8 GiB hard, 5 GiB reserved, 2 CPUs. So a repository that production cannot index gets no index in the bench either;
  - its state keys, with the suffix `_<ctxOrg>` (for example `hydrated_orgbench-flink`), and its keychain items `orgbench-local-api-key-<ctxOrg>` and `orgbench-local-user-key-<ctxOrg>-1` to `-N` (the personal agent keys).

  `up TWIN` hydrates, indexes and makes the key of each twin in its own parts. `backend start --twin TWIN` reads the planes and the codesearch of that twin, and `run.py` gives its `--twin`. `up` starts a missing store, and it does not recreate a running one (`--no-recreate`): its configuration names files of the checkout that started it, and a restart would stop the runs of other checkouts. A new image pin needs `down`, then `up`. `down` also stops the codesearch of each twin.
- **The stores** (`stack.yaml`, the Compose project `ctxpipe-bench`): Postgres (`127.0.0.1:5660`), ClickHouse (`127.0.0.1:8660`), a read-only Git server of the mirror of the context repo (`127.0.0.1:9660`), codesearch (`127.0.0.1:7660`), and an OpenTelemetry collector (`127.0.0.1:4360`). Postgres, ClickHouse, codesearch and the collector extend the services of the root `docker-compose.yml`, so that their image pins and builds stay in one file. The project, the ports and the volumes are not those of `pnpm dev:infra`.
- **The telemetry stays on the host.** The collector writes the spans and logs of the backend and of codesearch to `~/.cache/ctxpipe-bench/stack/otel/` (`traces.jsonl`, `logs.jsonl`: one OTLP JSON message on each line; a file above 200 MB moves to a backup beside it, and four backups stay). The recorder reads the runs of the environment `local-bench` (and `local-bench-NAME`, a named backend) from these files, with the same check as in HyperDX: one `mcp.tool` span for each answered call. No token is necessary, and no span goes to HyperDX.
- **The hydrate.** `up` hydrates the context repo of the twin at `workspaceSha` of `arms.json` (the SHA that the production bench Workspace serves) into the org `ctxOrg` and the Workspace `ctxWorkspace`, through the hydrate of `apps/backend/evals/knowledge` (`hydrate-twin.ts`), with a spend cap of $6 over all its attempts. The data stays in the volumes, so the next `up` makes no model call. A new volume of Postgres or ClickHouse needs a new hydrate: `status` fails, and `up` hydrates again. `stack.sh up TWIN` with another twin moves the Workspace to the context repo and the SHA of that twin, and hydrates it again: the switch is one command. A stopped hydrate continues from the stored state at the next `up`, with the rest of the cap: each attempt keeps its spend (`hydrate.json`) in `~/.cache/ctxpipe-bench/stack/hydrate/`, and an attempt that stopped with no record counts as its full cap. When the attempts spent the cap, `up` refuses to hydrate.
- **The knowledge planes.** A backend must read a knowledge plane that the projection of its own code made: a build that changes the projection (it raises `KNOWLEDGE_PROJECTION_CODE_VERSION`) reads other documents, relations or chunks. The plane of a checkout (`stack.sh plane CHECKOUT`) is `VERSION_COMMIT`: its projection version and the last commit of its history that set that version. The number alone is not enough, because two branches can raise the version to the same number for different changes (for example `16_e667e13ac` of `main` and `16_d3afe854d` of a candidate). The hydrated database `ctxpipe` (and the ClickHouse database `ctxpipe`) is the plane of the checkout that hydrated it: `up` records it in the state (`plane`). A stack that was hydrated before that record has the plane of the projection version of its Workspace, with the commit of the checkout of `stack.sh` that set that version. `backend start` gives a checkout with another plane its own Postgres and ClickHouse databases (`plane_<plane>`). The first start hydrates them with the code of that checkout: a copy of `ctxpipe` (the org, its key, the Workspace and the repository rows of the code index) with no head of the knowledge plane, and an empty ClickHouse database, so the projection writes each file again. Each plane has its own spend cap of $6 over its attempts (the label `TWIN@PLANE` in `~/.cache/ctxpipe-bench/stack/hydrate/`), and a stopped hydrate continues at the next start. The databases stay in the volumes, so the next build with the same plane, also in a later generation, makes no model call. A new plane has no stored vector, so its hydrate embeds each chunk again: about $2.40 and 20 to 45 minutes for the Zulip twin (the plane part of the first hydrate of 2026-11-29). A build that is older than the bench stack has no `hydrate-twin.ts`: `backend start` copies the script of this checkout into it, and the script calls the hydrate of the build. When `up` hydrates another twin, each plane hydrates that twin again at its next start. Codesearch reads the repository rows of `ctxpipe`, and a plane holds the copy of the day that it was made: after `up --reindex`, remove the databases of the planes (`drop database plane_<plane>` in Postgres and in ClickHouse, and the line `plane_<plane>` of the state) so that they are made again.
- **The code index.** After the hydrate, `up` indexes each repository that the Workspace links in codesearch, at the commit that its git source pins (`index-repos.ts`), so that `search_code` and `find_symbol` answer as in production. It runs only the codesearch steps of an ingestion (the workflow `repository-index`: the clone, Zoekt and SCIP) in a worker of its own, and then publishes the revision, as the native index proof of the backend does. It makes no model call. At each `up`, before the hydrate, the index and the keys, `stack.sh` migrates the database of the twin once with its own checkout, also when no hydrate runs: the indexer and the key minting of that checkout need its schema. The log is `migrate-<database>.log` in the state folder. A repository with no Zoekt index stays unpublished, so `status` fails and the next `up` indexes it again. A repository with a gap in its SCIP index is published with the issue, as in production (`complete_with_issues`), `status` names it with the command that indexes it again (`stack.sh up --reindex`), and a plain `up` does not index it again. The cause is CTX-1728: a SCIP indexer runs for a subproject that it cannot build. For example: on 2026-11-29, the Java SCIP indexer failed on the Android parts of `zulip-flutter` and `zulip-mobile`. A repository that serves its pin is not indexed again, unless a volume of the index (Postgres, the Zoekt shards, or the checkouts with the SCIP files) is new since the last index: then `up` indexes each repository again (`--rebuild`), and `status` fails until it did, and the indexes stay in the volumes of codesearch. `up` builds the codesearch image from its checkout only when the image is missing: to build it again, stop the stack (`stack.sh down`), remove the image `ctxpipe-bench-codesearch`, and run `up`. The backend of a checkout calls this codesearch (`CODESEARCH_URL`), and codesearch reads the repository rows of the hydrated database.
- **The time of a hydrate.** The first hydrate of a twin takes about 80 minutes, because the embeddings take most of the time. Start `up` with no time limit of its own: a runner that stops it after 30 minutes stops the hydrate.
- **The keys.** The model key is the key of `factory eval` (`MODEL_PROVIDER_API_KEY`, else the login keychain item `factory-model-provider`): the hydrate and the backend send each model call only to the providers of production (`MODEL_PROVIDER_ALLOWLIST`). `up` makes the org key of the CTX arm with `mint-key.ts` and stores it in the login keychain item `orgbench-local-api-key`. A new twin or a new volume gets a new key. No key goes into an argument, a log or a file of the repository. The key has no request rate limit, because the spend cap limits a run: `backend start` sets `rate_limit_enabled` to false in the copy of the database of each backend, also for a key that an earlier `up` made. Without that, a build before CTX-1760 refuses the key after 1,000 requests in an hour, and a generation goes above that.
- **The backend.** `backend start CHECKOUT` starts the backend of the checkout (`bun src/server.ts`, no worker) on the knowledge plane of its projection (above), on `127.0.0.1:3660` only (`LISTEN_HOST`: the MCP proxy of a trial reaches it as `host.docker.internal`, and no other host reaches a backend with the model key), with `AUTH_BASE_URL=http://host.docker.internal:3660`: with a loopback base URL, `/mcp` refuses each request of the MCP proxy (the DNS rebinding check). The backend reads a fresh copy of the database of its plane (`bench_run`), with the migrations of its checkout, so that the migrations of one backend never reach the next backend. The database of the twin has the migrations of the checkout of the last `up`. It reads no `.env` file of the checkout: Bun runs with `--no-env-file`, and the loader of the backend (`src/observability/load-dotenv.ts`) follows that flag. `backend start` refuses a port that a server answers on before it starts, so that no other server answers for the checkout. It prints the MCP URL, the environment of its spans and its plane, and its log is `~/.cache/ctxpipe-bench/stack/backend.log`. One backend of each name runs at a time: a second start fails. With no name, it is the backend of the smoke check. `--name NAME --port PORT` starts a named backend for a build of a generation: it has its own port, its own copy of the database of its plane (`bench_run_NAME`), its own log (`backend-NAME.log`) and its own environment of spans (`local-bench-NAME`), so that the builds of a generation run side by side on the same stores. `run.py --candidate` starts and stops them (see [Generations](#generations)). `down` stops each backend. `checkout REF` makes a detached worktree of the commit of REF in `~/.cache/ctxpipe-bench/checkouts/<sha>` and runs `pnpm install` there, once for each commit; to remove one, remove its folder and its `.ready` file, and run `git worktree prune`. Before the start, it builds the converter of the checkout (`cargo build --release` in `apps/backend/converter`; Cargo reuses an earlier build), because the secret scrubber of the backend is that converter, and the server does not start without it (ADR-072). The checkout needs `pnpm install` and rustup.

## The org of a user

`orgbench org STAGE` (`org.py`, [CTX-2118](https://linear.app/ctxpipe/issue/CTX-2118)) runs the benchmark on the GitHub org of a user. [YOUR-ORG.md](YOUR-ORG.md) is the guide of the stages. The parts are those of the published twins:

- **The twin.** `freeze` writes `~/.cache/ctxpipe-bench/orgs/NAME/twin.json`, in the shape of a twin of `arms.json`. `corpus.load_twin`, `loadTwin` of `twin.ts` and `stack.sh` read it when `arms.json` has no twin of that name. No data of the org goes in the repository.
- **The store.** `flink_pull.py` and `flink_freeze.py` pull and freeze the GitHub records, with the owner, the repositories and the dates of the org. The freeze rules are the same.
- **The questions.** `mine_github.py` gives T5 candidates only. `taskset.ts` makes the tasks, with `oneSplit`: each task is in `dev`, because nobody tunes on the tasks of a user. With `ANTHROPIC_API_KEY`, the steps send their Claude calls to Anthropic, and not through OpenRouter.
- **The headroom check.** `tasks` runs `checkout` and `oracle` on each task, and keeps a task when `oracle` is better by 0.2 or more. The main run takes these runs from the cache.
- **The arm `ctx`** reads the bench stack, with the backend of the clone. The hosted ctxpipe would read the live GitHub org, so it could see the records from after T.
- **The arm `tools`** has the GitHub MCP server on the store twin. With no Jira and no Confluence in the store, it has no Atlassian server.
- **The report.** `analyze.py` writes `report.md`, and `report_html.py` writes `report.html`. The smallest difference that a run can find is 2.8 × the standard deviation of the paired differences ÷ √tasks: 80% power at the 5% level.

## Generations

Production cannot serve unmerged code (D4), so a generation runs each of its builds on the bench stack (plan §5.4). A build is a git ref. One batch runs N candidate builds and the kept build on the same tasks and trials, and the keep rule compares each candidate with the kept build:

```sh
CTXPIPE_API_KEY=<org key of the bench stack> ANTHROPIC_BASE_URL=https://openrouter.ai/api ANTHROPIC_AUTH_TOKEN=… \
  ~/.cache/ctxpipe-bench/venv/bin/python packages/orgbench/runner/run.py --tier dev --out ~/.cache/ctxpipe-bench/runs/RUN \
  --kept origin/main --candidate REF1 --candidate REF2 --candidate REF3 [--no-tool-search-arm] [--sentinel 15] [--concurrency 4]
```

- **The builds.** `run.py` starts one backend of the bench stack for each build: the kept build is `kept`, and the candidates are `c1`, `c2`, …, in the order of `--candidate`. For each build, `stack.sh checkout REF` makes a detached worktree of the commit in `~/.cache/ctxpipe-bench/checkouts/<sha>` with its packages (once for each commit), and `stack.sh backend start CHECKOUT --name NAME --port PORT` starts its backend on port 3670, 3671, …, on its own copy of the database of the knowledge plane of its projection (`bench_run_<name>`), with the environment of spans `local-bench-<name>`. The builds with the same projection read the same plane; a build that changes the projection reads a plane of its own, which its first start hydrates (see [The bench stack](#the-bench-stack), "The knowledge planes"). `invocation.json` and the report name the plane of each build. At the end, `run.py` stops each backend. The plane follows only the code version: a change of the embedding model, the converter or the vision model that keeps the code version reads the plane of the kept build. A change to the ingest of the context repo needs a new snapshot of the twin, so a generation cannot test it.
- **The run folder** keeps the builds of its first invocation (`builds` of `invocation.json`, with the SHA of each build): a record names its build only by its arm, so `run.py` refuses to go on in a folder with other build SHAs.
- **The key.** Each build reads the org key of the bench stack (`CTXPIPE_API_KEY`, the login keychain item `orgbench-local-api-key`), because each copy of the database holds it.
- **One key for each agent.** The MCP server allows 8 calls in flight for each principal, and each org key of one org is the same principal. With one key, the agents of a build share that limit, and a burst of calls of a few agents gets `too_many_requests` (Step 21). `up` also makes 8 personal keys, each of its own bench user, a member of the bench org: the keychain items `orgbench-local-user-key-1` to `-8`. Give them comma-separated in `CTXPIPE_API_KEY`: each run takes a free key for its agent slot, so each agent is its own principal, as each person who connects is.
- **The arms.** The arm `ctx` becomes one arm for each build: `ctx:kept`, `ctx:c1`, `ctx:c2`, …. `--no-tool-search-arm` adds the diagnostic arm `ctx:kept-no-tool-search`: the kept build with Claude Code tool search off (`ENABLE_TOOL_SEARCH=false` in the agent environment). Claude Code then has no `ToolSearch` tool, and it sends each MCP tool in each request instead of a deferred tool that the agent loads with `ToolSearch`. The record shows whether the session had tool search (`toolSearch`: `ToolSearch` in the tools of the init event of the transcript), and the report counts those runs of each arm. The dry run of 2026-11-29 showed it: the kept arm had 30 session tools with `ToolSearch`, the diagnostic arm 29 without it. Each request of the diagnostic arm holds the full MCP tool schemas, so it is larger, and the gateway reserves more for it: give it the full run cap of the model. The diagnostic arm changes the harness, not the build, so it has no verdict.
- **The order.** The CTX arms of a task run in turn: on each task, the next build runs first, so that no build always runs first. With four agents at a time, the arms of a task run at about the same time, so a drift of the stack or of the model host hits each arm.
- **The baselines** come from the cache only when the invocation has a `--candidate`: a baseline run that is not in the cache is skipped. With `--kept` alone (one build, for example Step 21), the baseline arms run too. The exception is the **B1+ sentinel**: on the first `--sentinel` tasks (default 15, `tiers.json`), B1+ runs again and refreshes its cache record. The report compares each fresh sentinel run with the cached record that it replaced. When the mean drift is above `maxDrift`, the report says so: then run the baselines again with `--no-cache`.
- **The holdout confirmation.** The report names the top two candidates: the kept ones first, then the inconclusive ones, each by the delta of the score. A rejected candidate is never a top one. Run them again on the holdout split, which gives aggregates only: `run.py --tier holdout --kept REF --candidate TOP1 --candidate TOP2`.

The first generation (Gen 1) on the dev split, with Haiku, two trials and a cap of $20 (`--cap-usd 20`; the cap of the dev tier is $80):

```sh
CTXPIPE_API_KEY=<org key of the bench stack> ANTHROPIC_BASE_URL=https://openrouter.ai/api ANTHROPIC_AUTH_TOKEN=… \
  ~/.cache/ctxpipe-bench/venv/bin/python packages/orgbench/runner/run.py --tier dev --out ~/.cache/ctxpipe-bench/runs/gen-1 \
  --cap-usd 20 --kept origin/main --candidate REF1 --candidate REF2 --candidate REF3 --no-tool-search-arm
```

## The keep rule

The report of a generation has the keep rule of ADR-075 decision 9 for each candidate build (`ctx:c1`, …) against `ctx:kept`, over the tasks that both ran:

- **A win:** an L0 win, or an L2-process win. The L0 eval is `evals/knowledge` on its holdout split; give `analyze.py RUN --l0-win c1,c3` with the builds whose change it kept. An L2-process win is a lower argument error rate (argument errors for each MCP call) or a higher tool adoption (runs with an MCP call), where the 95% bootstrap interval of the gain over the tasks lies above 0.
- **Non-inferiority:** for the score, the cost ($ of a run) and the harm (the score on the tasks of the `harmFamilies`, T12), the 95% bootstrap interval of the per-task delta must exclude a loss larger than its margin (`tiers.json`: 0.05 of score, 20% of the kept cost, 0.05 of harm score). The margins are fixed before the run.
- **The verdict:** `keep` when it wins and each guard is non-inferior; `reject` when an interval shows a loss larger than its margin; else `inconclusive`, which does not keep the change. Fewer paired tasks than `minTasks` (10) are inconclusive. The report gives the delta, the interval and the margin of each guard, and the gain and the interval of each process metric.

## How to judge a change

The score of one run has much noise. One full dev run (30 tasks, 2 trials) has an error of about ±0.06 on the mean score, and a small fix is worth about +0.02 to +0.05. Thus a score run cannot show if a small fix is good or bad: 17 loops of [CTX-1665](https://linear.app/ctxpipe/issue/CTX-1665) showed this. Use the score only for a big bet.

- **A bug fix** (a small change to one mechanism): judge it by the process metrics of the report, not by the score. Ship it as a bug fix when its process metrics improve and its score shows no large loss.
- **A big bet** (a change that can move the score by much more than 0.06): run a score run of the full dev split with 4 or more trials (`run.py --tier dev --trials 4 --kept REF --candidate REF`), and read the keep rule (see [The keep rule](#the-keep-rule)).

**The process metrics.** `report.md` has a table below the score table, and `report.json` has `processMetrics` in each group. For each arm, it gives the mean of a run; with the kept build (`ctx:kept`), also the delta of each arm against `ctx:kept`, paired by task, with a 95% bootstrap interval over the tasks:

| Metric | What it is | Better |
| --- | --- | --- |
| Gold listed | The share of the gold sources of the task that a tool result named (a search hit, a list, a link in a record), or that the run opened (`goldListed` / `goldCount`). A task with no gold source has no value. | Higher |
| Gold opened | The share of the gold sources that a read tool read (`goldOpened` / `goldCount`): `Read` or a Bash command that prints the file, `read_file`, a GitHub MCP read of the record, or a Zulip messages request whose answer holds the thread. | Higher |
| Hits opened per search | For each search (ctxpipe, or a GitHub search), the share of its distinct refs that the run read after it; the mean over the searches of the run (`searches` in the record: the tool, the refs and the opened ones of each search). | Higher |
| Linked items opened | The opened refs that a result gave as a linked item (`linked`, or a result of `follow_links` or `get_related`). | Higher |
| `follow_links` calls | The calls of `follow_links` (or `get_related`). | — |
| Tool-search round trips | The `ToolSearch` calls of Claude Code (it loads a deferred MCP tool). | Lower |
| Input errors | The tool inputs that the tool or the MCP server refused as invalid (`InputValidationError`, `-32602`). | Lower |
| Failed tool calls | The MCP error results of the run (`mcpErrors`): tool errors and argument errors. | Lower |
| Empty results | The `search_code`, `search_knowledge` and `list_files` calls that returned no hit (`emptyResults`). The analyzer counts them from the transcript for a record of an earlier recorder. | Lower |
| Turns | The turns of the agent. | Lower |
| Agent seconds | The time of the agent. | Lower |
| Tokens | The input, output, cache-read and cache-write tokens of the run. | Lower |
| $/run | The cost of the run. | Lower |

A metric improves when the 95% interval of its delta is fully on the better side of 0. An interval that includes 0 shows no change.

**A targeted run.** A bug fix changes one mechanism, so run the candidate only on the tasks where that mechanism applies: `run.py --tier dev --kept REF --candidate REF --tasks a,b,c`. Choose the tasks before the run, from the transcripts of an earlier run of the kept build (the trial folders of its run folder): take the tasks where the agent hit the defect that the fix removes, for example an empty `search_code` result or an argument error of one tool. Also add some tasks where the mechanism does not apply, to see harm. Then read the process metrics of the candidate on these tasks. The keep rule needs at least `minTasks` (10) paired tasks, so a smaller targeted run is always inconclusive on the score.

## The smoke check

The smoke tier is also a check of the check manifest: `eval:bench:packages/orgbench/runner/tiers.json#smoke` ([`scripts/checks/evals.mjs`](../../scripts/checks/evals.mjs)). `factory check` selects it only when a file of the MCP tool surface changes: each tool with its name, description and input schema (`src/mcp/tools.ts`, `src/mcp/tools/`), the tool registry and framework (`src/mcp/framework/`), and the agent guidance (`plugins/ctxpipe/skills/`), without tests. No other change selects it, and no model step adds or drops it (`selectBy: "inputs"` in the manifest).

When the tool surface of the checkout has no verdict, the check runs the smoke tier on the host, in the same step of `factory check`. It calls `run.py --tier smoke`:

- The Harbor environment is `~/.cache/ctxpipe-bench/venv`, which each worktree shares. Before each run, the prerequisite `bench-smoke` makes it with `uv` when it is missing, and syncs it to the hash-pinned `requirements.txt` of the checkout (`uv pip sync --require-hashes`), because `run.py` gives it the keys.
- The prerequisite also needs the bench stack (`stack.sh status`): when the stack is not up, not hydrated or not indexed, it fails with the command that fixes it. The recorder reads the spans of each run from the span files of the stack, so the check needs no HyperDX value.
- The MCP of the CTX arm is the backend of the checkout on the bench stack: the runner starts it (`stack.sh backend start`), runs the tier against it (`--telemetry-env local-bench`), and stops it.
- The runner reads the keys at run time: the model key of `factory eval` (`MODEL_PROVIDER_API_KEY`, else the login keychain item `factory-model-provider`, an OpenRouter key, for the endpoint `ORGBENCH_MODEL_BASE_URL`, default `https://openrouter.ai/api`) and the org key of the stack (only the login keychain item `orgbench-local-api-key`: no variable, because a variable of the host can hold the key of the production bench org). It gives them only to the environment of `run.py`, never in an argument, a log or a file. `run.py` gives the model key only to the model gateway and the org key only to the MCP proxy.
- The run folder is `~/.cache/ctxpipe-bench/runs/smoke-<hash>`. One run at a time runs for each surface (the lock `~/.cache/ctxpipe-bench/smoke/<hash>.lock`): a second check of the same surface fails and spends nothing.
- CI never runs the tier. With `CI` set, a missing verdict fails the prerequisite with the fix.

The same run by hand:

```sh
… CTXPIPE_API_KEY=<local key> ~/.cache/ctxpipe-bench/venv/bin/python packages/orgbench/runner/run.py --tier smoke \
  --out ~/.cache/ctxpipe-bench/runs/smoke-<date> \
  --mcp-url http://host.docker.internal:3660/mcp --telemetry-env local-bench
```

- It runs the CTX arm with Haiku on the smoke list, 1 trial, with a cap of $0.30 for each run in the model gateway and $3 for the invocation. The gateway reserves the cost of each request before it sends it (see [The model key stays in the model gateway](#the-model-key-stays-in-the-model-gateway)), so the cap limits the size of the context, not only the spend. With a cap of $0.15 and the earlier reserve (each byte of the body at the highest input price), 13 of 20 runs on the bench stack (2026-11-29) had a request refused when the context of the run grew past about 170 KB with the results of the code tools, although each run spent only about $0.014. A cap of $0.30 allows a context of about 400 KB.
- It writes one verdict for each hash of the tool surface to `~/.cache/ctxpipe-bench/smoke/<hash>.json`. The hash is over the path and the bytes of each file of the surface (`node scripts/checks/evals.mjs surface`, tracked and new files). When the verdict of the surface is there, the smoke tier makes no run and costs $0 (`--no-cache` runs it again). A run that the cap stopped, or that has an infrastructure error, writes no verdict.
- Only the smoke list of `tiers.json` in `tasks/<twin>` gives the verdict that the check reads. A run of other tasks (`--tasks`, `--tasks-dir`) keeps its verdict under `<hash>-<hash of the tasks>.json`.
- The `--out` folder of a smoke run holds the runs of one tool surface: a folder of another surface is refused.
- Production serves the tools of `main`. Thus the smoke tier refuses the production MCP when the surface of the checkout is not the surface of `origin/main`: give the MCP of a local stack of the checkout. The smoke tier cannot see which tools a local stack serves; the person or agent that starts it from the checkout states it (the check starts the backend of its own checkout).
- The verdict is a breakage check, not a measure: it fails on an invalid run (D5), an infrastructure error, an own-service error, an argument error rate above 0.5, more than half of the tasks with no MCP call, more than half of the runs stopped at a limit, or a score more than 0.4 below `referenceScore` (set from the first baseline; `null` until then).
- The check reads the verdict of the tool surface of the checkout: it passes or fails as the verdict does. When the tier writes no verdict, the check fails, and its log holds the output of `run.py`. It is stochastic, so it has no key and `factory check` stores no pass; it reads the verdict again at no cost. No job of PR CI runs it: the merge gate lists it as `not run by PR CI`.

## The record of a run

`runs.jsonl` holds one record for each run: the score (and `rawScore`, the score of the grader before an own-service error), the matched facts, the tokens (input, output, cache read, cache write), the Claude Code cost, the gateway total, the turns, the agent time and the wall time, the tool calls of the transcript, the MCP error results (`mcpErrors`: the tool error code, or `schema` for bad arguments that the MCP SDK refused), the argument errors, the own-service errors, the MCP searches and lists with no hit (`emptyResults`), the gold sources that the run listed and opened (`goldListed`, `goldOpened`, of `goldCount`), each search with its refs and the opened ones (`searches`), the linked items opened, the `follow_links` calls, the tool-search round trips and the input errors (`record.py`, `process_facts`), the snapshot that a CTX run read (`served`: the `branch@sha` of each hit and file in the MCP results, for example `main@<sha>` for the Workspace and `<sha>@<sha>` for a pinned repository), the OpenRouter generation of each answer and the BYOK check (`generations`, `byok`), whether the session had Claude Code tool search (`toolSearch`), the proxy counts, the server spans (calls and error codes for each tool, ClickHouse spans, Jev calls, model cost), the D5 proof (`valid`, `invalidReasons`), and the error class (`infra`, `own-service`, `refused` or none). The trial folder of each run holds the full transcript (`agent/claude-code.txt`, `agent/trajectory.json`) and the verifier output.

## The report

`analyze.py` writes `report.json` and `report.md`. For each model and corpus size, it gives:

- for each arm: the mean continuous score, pass@1 (the first trial of each task), pass^k (each of the first k trials passes; k is the smallest count of trials of a task), $/task (the mean cost of one run), $/success, the mean tokens, the wall time and the turns;
- the paired delta of each arm against the arm `tools` (`pairedTools`, the primary comparator), against the arm `checkout` (`pairedCheckout`, the floor) and against B1+ (`paired`): the mean over the tasks of the difference of the mean trial scores, with a 95% bootstrap interval over the tasks, and the strata by `family`, `lexical_hook` and repository count;
- the process of the CTX arm: the MCP calls and their share of the tool calls, the tasks with no MCP call, the argument errors and their rate, the runs with an own-service error, the server tools, the Jev calls, the D5 counts, and the served snapshots (two SHAs of the Workspace branch mean that the snapshot changed during the runs);
- for a generation: one row for each candidate build (and the diagnostic arm), with its ref and SHA, the verdict, the score and its delta against the kept build with the 95% interval, the cost and its delta, the harm delta, the tool adoption and the argument error rate with their gains, and the reasons of the verdict (see [The keep rule](#the-keep-rule)); the top candidates with the command of their holdout confirmation; and the drift of the B1+ sentinel;
- the process metrics of each arm, and with the kept build, the delta of each arm against it (see [How to judge a change](#how-to-judge-a-change)); the runs table of `report.json` has each search of a run with its refs and the opened ones;
- the failure class of each failed run: own-service error, infra (an infrastructure error that did not run again), tool not used (a CTX run with no MCP call), reasoning with gold opened (the run opened a gold source, or the arm is ORACLE), bad args (an argument error and no gold source opened), or retrieval miss.

## The GitLab twin

The GitLab twin ([CTX-1912](https://linear.app/ctxpipe/issue/CTX-1912)) is the second org after Zulip with real cross-project work. Its scope is the delivery and Gitaly groups: Omnibus, the Helm charts, CNG and Gitaly, `gitlab-org/gitlab` (only the items with the labels `devops::gitlab delivery`, `group::build` and `group::gitaly`), and the epics of `gitlab-org` with these labels, and the handbook design documents. T is 2026-10-15T00:00:00Z. Without a token, gitlab.com allows 60 requests an hour (and 500 a minute), so the pull has a cut like the Flink twin (2026-12-05): the items created on or after `created_after` (2025-10-15) and updated on or after `since` (2026-09-15, one month before T), also each such item updated after T. The merge requests of `exclude_author` (the dependency update bot) are left out. The Operator, GitLab Shell, the Runner, the container registry and the artifact registry have `closure_only`: the pull lists none of their items, and `closure` pulls each of their items that a pulled item names. When the scope or the closure rule changes, move `DIR/raw/items` away and pull again (an item that an older rule saved has no `closure` mark, so it would be a source): the freeze reads each item of that folder, and the HTTP cache keeps the reads that the new scope shares. The data stays in `~/.cache/ctxpipe-bench/gitlab/`.

GitLab has no Jira and no Confluence. The twin translates its data into the vendor-JSON store of the Flink twin, so that the same mocks and converters read both orgs. The store spec, `store_check.py`, `store-to-context.ts` and `store_twin.py` come with the Flink twin ([#1335](https://github.com/ctxpipe-ai/ctxpipe/pull/1335)).

| File | What it does |
| --- | --- |
| `gitlab_api.py` | A cached reader of the public gitlab.com API. It writes each response to one file, so a second run makes no request. It is anonymous only (the CTO decision of 2026-12-05: the data is public): it sends no token and stops when `GITLAB_TOKEN` is set, so each saved answer holds only what the public sees. Each cache record has the mark `anonymous`; the client reads a record without it (from an older client) again. Without a token, gitlab.com allows 60 requests an hour for each IP, in a window that ends on the hour (`unauthenticated_traffic_per_ip`), and 500 a minute (`throttle_unauthenticated_api`); the lower limit applies, so the pull plans for 60 an hour. `--budget` stops a run after a number of requests (exit 75). A 429 that asks to wait more than five minutes also stops the run (exit 75). After a shorter 429 or a 5xx, the client waits and tries again; after eight tries that end with a 429 it stops the run (exit 75), and after eight that end with a 5xx or a network error it raises an error (exit 1). |
| `mine_gitlab.py` | `pull`: the work items (issues, tasks, epics) and the merge requests of the scope, with all their notes, through GraphQL (the REST notes endpoints do not serve an anonymous reader). The pull lists the items created after `created_after` and updated in the window of the scope (`since` to `until`), and then the items updated after `until`, because an item from before T can still change later. `closure`: each scoped item that a list item updated after T names and the pull did not get (one hop: a closure item has the mark `closure` and is never a source). A linked item that changed after T gets all its pages, because the freeze needs its notes after T. Another linked item keeps the answer by iid (its first 30 discussions), with `partial_discussions` when it has more. A linked item that GitLab does not give to an anonymous reader (gone, moved, or in a hidden project or group) goes into `DIR/raw/unavailable.json`: the closure does not ask for it again. `labels`: the label titles. `confidential`: the confidential flag of each pulled work item and epic, read again with no cache just before the freeze (an item can become confidential after the run that pulled it); the freeze runs only after it. `visibility`: what an anonymous reader sees of each namespace (asked again in each run, not from the cache): the visibility, and the access level of the issues and the merge requests of a project. `freeze`: the view at T of each public item, from its system notes. `authors`: the GitLab login of each handbook commit that the translation names (git holds only the names). |
| `translate_gitlab.py` | The store from the view at T. Issues and epics become Jira issues, merge requests become GitHub pull requests, and handbook pages become Confluence pages. Markdown becomes Jira wiki markup and storage XHTML through pandoc. |
| `pull_gitlab.sh` | The pull loop: `pull`, `closure`, `labels`, `visibility` and `confidential`, then `freeze`. Each step has a budget of 55 requests and a time limit of 50 minutes. The loop starts the steps again two minutes after the next hour, only after exit 75, and at most 72 times; any other exit code stops it. Its pid is in `PIDFILE` (the third argument, a file in a `.lead/` folder, for example `.lead/pull.pid`) while it runs; `kill $(cat PIDFILE)` stops the loop and its running step. A second start refuses to run while that pid lives. |
| `mine_gitlab_test.py` | The tests of the pull and the miner (`python3 -m unittest mine_gitlab_test` in this folder). Each paging loop stops at the end of a list, and a cursor that repeats or a list longer than the page limit (cached reads included) is an error. A second run of the closure does not grow its target (one hop), and a light closure item keeps its first page. The closure does not ask again for a linked item that GitLab does not give. The client is anonymous only. The miner takes no gold from a partial record. |
| `gitlab_refs.py` | The cross-references of GitLab Markdown: `#1`, `!2`, `&3`, a path form (`gitaly#1`, `gitlab-org/charts/gitlab!2`), a gitlab.com URL (also the older form with no `/-/`) and a handbook URL. |
| `mine_gitlab_tasks.py` | The candidate tasks (T5 decision trails and T8a cross-project changes) from the items after T. The gold names context paths (`--refs`). A record with `partial_discussions` is never gold: a claim could rest on a discussion that the pull did not read. |
| `gitlab_fidelity.py` | The search fidelity of the store twin against the list search of gitlab.com. `--held` limits gitlab.com to the items of the store, so it tests the search alone. |
| `plans/orgbench-gitlab-v1.plan.json` | The repositories of the twin and their commits at T. |

The steps:

```sh
sh packages/orgbench/runner/pull_gitlab.sh SCOPE DIR PIDFILE   # pull, closure, labels, visibility, confidential, freeze
python3 packages/orgbench/runner/translate_gitlab.py --scope SCOPE --dir DIR --handbook HANDBOOK_AT_T
python3 packages/orgbench/runner/mine_gitlab.py authors --scope SCOPE --out DIR
python3 packages/orgbench/runner/translate_gitlab.py --scope SCOPE --dir DIR --handbook HANDBOOK_AT_T
python3 packages/orgbench/runner/store_check.py DIR/store
bun apps/backend/evals/bench/store-to-context.ts --store DIR/store --out DIR/context --refs DIR/refs.json
python3 packages/orgbench/runner/mine_gitlab_tasks.py --scope SCOPE --dir DIR --out candidates.json --refs DIR/refs.json
```

### The view at T

The pull gets the items as they are now. The freeze makes the view at T:

- An item made after T, and each note after T, is not in the view.
- Only public text enters the view. The pull is anonymous, and the freeze also leaves out a confidential item, an internal note, and each item of a namespace that an anonymous reader does not see now.
- The description at T comes from the version that the last description note at or before T holds. When the first edit is after T, GitLab gives no older text: the item stays with an empty body.
- A checklist tick writes a `task` note and no version. The freeze undoes each tick after T on the body, or applies again each tick between the version and T. When no line of the body has the item of a tick, or the body was edited after T with no note that tells how, the body is unknown and stays empty.
- A comment edited after T is left out, because GitLab keeps no history of a comment.
- The title, the labels, the assignees, the reviewers, the parent, the children and the linked items at T come from the system notes after T, undone in reverse order. A note that names no person (`removed assignee`) makes the assignees at T unknown: the view has none.
- A merge request that was marked ready or draft after T gets back its title prefix (`Draft:`) at T. Its draft state at T comes from that title, as in GitLab.
- GitLab writes no system note for a merge. A merge request is merged at T when its merge time is at or before T.
- The changed files of a merge request that got commits after T are left out.

### The translation

- Each project is one Jira project (`GITLAB`, `OMNIBUS`, `CHARTS`, `CNG`, `OPERATOR`, `GITALY`, `SHELL`, `REGISTRY`, `ARTREG`, `RUNNER`). The iid is the number: `gitaly#123` is `GITALY-123`.
- Each group with epics has its own number space, so each group is one Jira project of the type `Epic`: `gitlab-org&25165` is `EPIC-25165`, and `gitlab-org/build&17` is `EBUILD-17`. `manifest.gitlab.epicGroups` lists the groups.
- A child issue holds its epic in `Epic Link`. A task under an issue is a `Sub-task`. An epic under an epic is a `Hierarchy` link.
- `group::x` becomes a component, `type::x` the issue type, `priority::x` the priority, and `workflow::x` the status. Each label also stays in `labels`.
- An approval is a review `APPROVED`. A request for changes is a review `CHANGES_REQUESTED`. An approval that was taken back before T (`unapproved`) is a review `DISMISSED`. The approvals at T come from these system notes, because the freeze keeps only the notes at or before T. A diff thread is a review `COMMENTED` with its review comments.
- Nested paths become one repository name: `gitlab-org/charts/gitlab` is `gitlab-org/charts-gitlab`.
- Each reference to an item of the store is rewritten to the form of the target system. A reference to an item outside the store stays as it is. `notes/translate-report.json` counts each form.
- A deleted user is the login `ghost`, as GitLab shows it.
- The author of a handbook page version is the GitLab login of its commit (`authors`), with the git name as the display name.

### Known limits

- The anonymous limit of gitlab.com is 60 requests an hour. The lists of the scope of 2026-12-05 gave 3,050 items in 24 hourly runs (about 2.3 items a request). A linked older item gives about 0.5 items a request, because its threads are long.
- **The closure is cut (lead decision, 2026-12-07).** It follows one hop from the 2,319 list items updated after T only (the source of the trails), not from the older list items (about 600 more linked items). A linked item with no change after T keeps only its first 30 discussions; the freeze report counts these partial items for each project, and the miner takes no gold from them. The freeze report also counts the unavailable linked items for each project: the pull has no record of them, so no gold names them. It also splits them in two classes. An iid above the largest pulled iid of its kind and project is not a real item. Each other unavailable item can be real (hidden, gone or moved), or it can be a reference of a wrong kind or project. The cut is the same for both arms: the store, the mocks of the baseline and the context repository read the same items.
- **The link parser of the bench reads the text of a Markdown link as a reference (a bench limit).** In `[#15032045514](https://gitlab.com/gitlab-org/build/CNG/-/jobs/15032045514)`, GitLab shows a link to a job, but `gitlab_refs.refs` also finds issue #15032045514. The closure asks for such an item one time and records it as unavailable. No gold names it. The translator keeps the link of the job. The limit is the same for both arms.
- **The anonymous limit is for each IP, and other clients can share the IP.** Two hourly runs of the pull got `429 unauthenticated_traffic_per_ip` after 7 and 15 requests, in an hour in which the pull had sent no other request. The loop treats a 429 as "try later" (exit 75), so such a run only delays the pull by one hour.
- GitLab search also finds the text of an HTML comment (the hidden text of an issue template). The Jira markup leaves such comments out.
- `ee/` code of `gitlab-org/gitlab` has a source-available license. The checkouts hold it. No published artifact can hold it.
