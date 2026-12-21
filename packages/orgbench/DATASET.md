# Dataset card: OrgBench data

This card answers the questions of [Datasheets for Datasets](https://arxiv.org/abs/1803.09010).

| | |
| --- | --- |
| Releases | [`orgbench-data-v1`](https://github.com/ctxpipe-ai/ctxpipe/releases/tag/orgbench-data-v1): Flink, GitLab and Zulip. [`orgbench-data-v2`](https://github.com/ctxpipe-ai/ctxpipe/releases/tag/orgbench-data-v2): pytest-dev and OpenMRS, and the ctxpipe pages of Zulip. |
| Sums | [`data/manifest.json`](data/manifest.json) (release, size and SHA-256 of each archive) |
| Canary | The GUID `canary` in `data/manifest.json` |

| Archive | What it holds |
| --- | --- |
| `orgbench-flink-v1.tar.gz` | The vendor-JSON store and the context tree of Apache Flink, and its refs map |
| `orgbench-gitlab-v1.tar.gz` | The vendor-JSON store and the context tree of GitLab |
| `orgbench-zulip-v2.tar.gz` | The context tree of Zulip |
| `orgbench-zulip-v2-knowledge.tar.gz` | 36 pages that ctxpipe wrote about the Zulip repositories. `orgbench fetch zulip-v2` puts them into the context tree. |
| `orgbench-tasks.tar.gz` | The dev and holdout tasks of these three twins. A clone has them in [`tasks/`](tasks/). |
| `orgbench-pytest-dev-v1.tar.gz` | The vendor-JSON store, the context tree and the tasks of pytest-dev |
| `orgbench-openmrs-v1.tar.gz` | The vendor-JSON store, the context tree and the tasks of OpenMRS |

## Motivation

We made OrgBench to measure if a context tool helps a coding agent with questions that span a whole organization. The public benchmarks that we know ask about one repository, or about code only. [ctxpipe](https://ctxpipe.ai) made the data and paid for it.

## Composition

**A twin** is a public organization, frozen at a date T.

| Twin | T | Records at T | Public tasks (dev / holdout) |
| --- | --- | --- | --- |
| `flink-v1` | 2026-09-15 | 7,767 Jira issues, 807 wiki pages, 4,724 mails, 5,254 GitHub issues and pull requests | 39 / 10 |
| `gitlab-v1` | 2026-10-15 | 1,338 issues and epics, 638 handbook pages, 1,473 merge requests | 32 / 7 |
| `zulip-v2` | 2026-08-01 | 13,094 GitHub issues and pull requests, and 292 files of chat topics | 27 / 30 |
| `pytest-dev-v1` | 2026-09-01 | 3,604 GitHub issues and pull requests | 8 / 0 |
| `openmrs-v1` | 2026-09-01 | 2,283 Jira issues, 1,196 wiki pages, 3,097 GitHub issues and pull requests | 8 / 0 |

- **The store** holds the JSON of each vendor API: GitHub, Jira, Confluence and the mailing list archive. The arm `tools` reads it. Zulip has no store: we kept only the Markdown.
- **The context tree** holds the same records as Markdown, without the pull requests that were open at T (see [Known limits](#known-limits)). The arms `b1plus` and `oracle` read it, and ctxpipe ingests it for the arm `ctx` ([how](README.md#run-the-arm-ctx)).
- **The refs map** (Flink) gives the context path of each record of the store.
- **Code is not in the archives.** The [plans](plans/) name each repository with its commit.
- **GitLab is translated.** Its issues and epics have the shape of Jira, its handbook pages the shape of Confluence, and its merge requests the shape of GitHub pull requests.
- **A task** is a folder with the question (`instruction.md`), its metadata (`task.toml`), and the gold: the records, the claims and a reference answer (`tests/gold.json`).

**The two twins of the second release** are small. We made them with the stages of [YOUR-ORG.md](YOUR-ORG.md), to prove that the stages work on an org that is not one of the first three. Each task has the split `dev`: there is no holdout and no sealed task.

- **`pytest-dev-v1`** has four repositories (pytest, pluggy, pytest-xdist and pytest-asyncio) and no source outside GitHub. It has one full run, Step 28 of the [results](README.md#results).
- **`openmrs-v1`** has three repositories (openmrs-esm-core, openmrs-esm-patient-chart and openmrs-esm-patient-management), the Jira project O3 and the Confluence space `docs`. It has no full run yet, so we publish no score for it.

A third split, `sealed`, is private. The files `dataset.json` name each sealed task only by a hash. We use it to find out if the public tasks leaked into a model.

**People.** The records of each twin but Zulip hold the public names and logins of people, and the mail addresses that they posted in public. The Zulip records have pseudonyms (`person-0138`) in place of names.

**Masked keys.** In the first release, 48 public records (66 files) held a value with the shape of a key: an S3 key pair, cloud key ids, API keys, test tokens, and signed links to images that are no longer valid. The archives have a marker, `[REDACTED:…]`, in place of each value, so that the release does not spread a key that a person posted by mistake. No such record is gold of a task. A placeholder such as `user:password@host` stays in the first release; we looked at each value of that form. The scan of a later release masks `scheme://user:password@` too. The published results come from runs on the records with no mask.

In the second release, the scan masked 59 files: 7 records of pytest-dev and 24 of OpenMRS. Most values are signed links to images. No such record is gold of a task. The scan now also reads each string of a JSON file with no escapes, because an escape can hide a value from a rule. The OpenMRS wiki also documents default and demo passwords of its software. They have no shape of a key, so they stay.

## Collection

We read the public APIs of each system between November and December 2026: GitHub, the Apache Jira, wiki and mailing list archive, GitLab (with no login), the public channels of chat.zulip.org, and the public Jira and wiki of OpenMRS on Atlassian Cloud (with no login). GitLab records that are confidential are not in the data. The file `llms.txt` of chat.zulip.org asks for the permission of its administrators before a bulk download. We did not ask for it.

The freeze removes what came after T: a record, a comment or a commit from after T is not in the data. A Jira description or a wiki page that changed after T has its text at T. Another text that changed after T is left out.

## How we made the tasks

1. A script finds an event after T (an issue, a pull request or a mail thread) that links records from before T.
2. A model writes the question from the words of the event, with no id, link or title of a record.
3. Three judge models check that the records answer the question, and that the text gives nothing away.
4. A task is out when a model answers it from memory.
5. A task stays only when the gold records score at least 0.2 more than the checkout alone (each twin but Zulip).

[RUNNER.md](RUNNER.md#the-flink-task-set) has the counts of each step.

## Uses

Use the data to compare context tools, retrieval systems and agents. Report dev and holdout results apart. Do not tune on the holdout.

Do not train a model on this data. Each file of the archives ends with a line that holds the canary GUID, and `orgbench fetch` removes that line from the files on your disk. If you read an archive with another tool, remove the last line of each file: a JSON file is not valid with it.

Do not use the data to make profiles of the people in it, or to contact them.

## Distribution

The archives are assets of a GitHub release. The text of each record belongs to the person who wrote it, and the terms of its source apply: the Apache Software Foundation, GitHub, GitLab, Zulip and OpenMRS. The archives hold no file, diff or patch of the `ee/` folder of GitLab. 12 review comments on files of that folder quote some lines of code.

Our own part (the tasks, the claims and the reference answers) has the [MIT license](../../LICENSE).

To ask for the removal of a record, [open an issue](https://github.com/ctxpipe-ai/ctxpipe/issues/new). We then make a new release with no such record.

## Maintenance

ctxpipe maintains the data. A published archive never changes: a correction makes a new tag and a new entry in `data/manifest.json`. The tasks get older as models train on newer text, so a new set will have a later T.

Report a broken task with the form [OrgBench: broken task](https://github.com/ctxpipe-ai/ctxpipe/issues/new?template=orgbench-broken-task.yml).

## Known limits

- **The copy of the vendor tools helps the baseline.** On the searches of the agents, the local copy showed as much gold as the real APIs, or more (Flink: 230 records against 217). So a gain of ctxpipe can only look smaller than it is.
- **The arm `ctx` has no open pull request.** ctxpipe keeps only closed pull requests, so the context tree leaves out those that were open at T: 580 in Flink, 196 in GitLab, 183 in pytest-dev and 201 in OpenMRS. The arm `tools` sees them. The gold of a task never has one.
- **The tasks come from links.** A question exists only when people linked the records. Work with no links is not in the set.
- **The sets are small.** With 7 to 39 tasks, the intervals are wide. With its 8 tasks, `pytest-dev-v1` finds a difference of about 0.04 or more (80% power), and only for one org.
- **`pytest-dev-v1` has one kind of source.** Its records are all on GitHub, so it does not test an org that also has a tracker, a wiki or a mailing list.
- **`openmrs-v1` has no full run.** We ran only the steps that make the tasks, and dry runs of one task.
- **The models of the ctxpipe ingest are newer than T.** They were released up to 2026-10-26, so they can know facts from after T.
- **ctxpipe has no Jira connector.** In the arm `ctx`, the Jira issues of Flink, GitLab and OpenMRS have the shape of Linear issues, and the mails of Flink the shape of Slack threads.
- **Flink is scoped.** The data holds 7,767 of 40,606 Jira issues: those with a change from 2025-03-15 on, and those that they link.
- **The Flink store holds a few facts from after T.** We found them after the runs, and we did not measure their effect on the scores. None is the text of an issue, a comment or a page.
  - 166 Jira sub-tasks show the status that their parent had later. Only the arm `tools` sees it, so it can only help the baseline. 8 of these sub-tasks are gold records, in 5 tasks.
  - 20 remote links on 17 Jira issues were added after T. Each one names a record that existed at T. Both arms see them. One of these issues, FLINK-40568, is a gold record of one task, `flink-t5-pulls-flink-29200`. Its late link goes to a wiki page that is also a gold record of that task, so it can help both arms to find that page.
  - 2 sub-tasks name a parent that was made after T (FLINK-41336). Both arms see its key, and the arm `tools` also sees its title and status. No gold record is one of them.
- **One harness.** The published results use Claude Code with Claude Sonnet 5.5.
- **Judges are models.** Three models of three families score the claims. We did not yet compare them with human labels.
