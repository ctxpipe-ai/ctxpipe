# ADR-075: OrgBench measures context engines with real agent harnesses on public org twins

**Status:** Accepted (the CTO, 2026-11-25; revised 2026-11-28, 2026-11-29, 2026-12-01, 2026-12-02, 2026-12-12 and 2026-12-22) | **Date:** 2026-11-25 | **Tags:** evals, benchmark, mcp, knowledge, harbor, competitors | **Ticket:** [CTX-1659](https://linear.app/ctxpipe/issue/CTX-1659) | **Plan:** [OrgBench plan](https://linear.app/ctxpipe/document/orgbench-plan-964f4e6e4395)

## Revision (2026-12-22): OrgBench uses Claude 5.6

The CTO decided on 2026-12-22 that OrgBench uses Sonnet 5.6 and Opus 5.6 in place of the 5.5 models: "do not over engineer it or overcomplicate. Just use 5.6". This holds for the agents, for the Claude judge of the panel and for the steps that make a task set.

- **An accepted risk (decision 6).** The training data of the 5.6 models goes to October 2026, which is after the T of the Zulip and Flink twins. A 5.6 model can know an answer with no source, so an arm with no context tool can score higher.
- **Old and new scores.** OrgBench measures with the current model. The CTO: "we can still compare them. We just have to understand that that change has happened." So the report names the exact model, and a comparison across the change says that the model and the Claude judge changed. In one run, each arm still has the same model (decision 3). The published results stay as they are, on Sonnet 5.5.
- **The judge (decision 8).** The panel gets Sonnet 5.6 with no new calibration against the human labels. This is an exception to decision 8 for this change.

## Revision (2026-12-12): OrgBench is a public package of this repository, with its data and its receipts

The CTO decided on 2026-12-12 how OrgBench becomes public ([CTX-2116](https://linear.app/ctxpipe/issue/CTX-2116), [CTX-2117](https://linear.app/ctxpipe/issue/CTX-2117)). This revision changes decisions 8, 12 and 14, the BYOK rule of 2026-11-29, the licenses rule of 2026-12-02 and one consequence.

| Question | The CTO's answer |
| --- | --- |
| Where does the public benchmark live? | In a package of this repository, not in a repository of its own. |
| Do we ask the ASF before we publish the data? | No. We publish the data sets as they are. |
| Do vendor terms stop the publication of a result? | No. We publish the vendor results, the hosted Rovo server of Step 27 too. |
| Do we publish transcripts? | No full transcripts. |
| Can a public user run it with no OpenRouter BYOK? | Yes, with a direct Anthropic key. Our own runs keep the BYOK check. |

- **The package.** `packages/orgbench` holds the runner, the judge, the graders, the tasks, the plans and the CLI (`fetch`, `run`, `report`). The first Zulip twin (v1) is not in it. It runs from a clone: it is private on npm. It imports no source of `apps/backend`. The parts that need the backend stay in `apps/backend/evals/bench/`: the bench stack of the arm `ctx`, the converters into the mirror shapes and the steps that make a task set.
- **The data.** The assets of a GitHub release hold the store and the context tree of each twin, and the public tasks. A manifest in the package holds the release and the SHA-256 of each archive, so a later release can add a twin and the earlier ones stay. The second release (2026-12-13, the CTO: "when you already ran them you can include them in the dataset") adds pytest-dev and OpenMRS, two small sets with only dev tasks. OpenMRS has no full run and no score. Each file ends with a canary GUID that `fetch` removes. Code is only a repository URL and a commit. The sealed tasks stay private.
- **Masked keys.** 48 public records (66 files) of the first release hold a value with the shape of a key, such as an S3 key pair, an API key of Zulip or an expired signed link. The archives have a marker in place of each value. No such record is gold of a task. A release never changes: a correction makes a new tag. The runs of Steps 21 to 28 read the records with no mask. From the second release on, the scan also reads each string of a JSON file with no escapes, because an escape can hide a key value from a rule.
- **The receipts.** A receipt is the public record of one run. It holds only fields of the run record: the answer, the score, the verdict for each claim, the cost, the tokens, the turns, the count of each tool call, the config and the commits. The receipts of the holdout runs are public too, because their tasks are public. One more file, `receipts/summary.json`, holds only counts and means that the run records do not give: a count over the transcripts of step 23, the replay of its searches, and the mean scores of steps 0 to 20.
- **The chat of Zulip.** The `llms.txt` of chat.zulip.org asks for the permission of its administrators before a bulk download. We did not ask, under the decision above, and the dataset card says so.
- **The secret scrub.** The package scrubs each judge call and each published file with the Kingfisher binary, a locked dependency with hashes, because the package has no backend converter ([ADR-072](ADR-072-scrub-secrets-before-every-model-call.md)). It stops when the binary does not run.
- **The direct Anthropic key.** A user can set `ANTHROPIC_API_KEY`. The model gateway holds that key and enforces the cap of the run, and the Claude judge uses it too. The two judges that are not Claude still go through OpenRouter. The runner refuses both kinds of key at a time, so a run of ours does not lose the BYOK check.

## Revision (2026-12-02): two new org twins, Apache Flink and GitLab, on a vendor-JSON store

The CTO (2026-12-01): "the dataset is one of the main problems, we need to resolve this". The Zulip twin has almost no work across repositories, no wiki and no separate tracker. Thus most of its questions have their answer in one place, and only about 10 of its questions need several sources. ctxpipe claims value where an answer joins several sources and several repositories. This revision adds two twins where real work does that ([CTX-1911](https://linear.app/ctxpipe/issue/CTX-1911), [CTX-1912](https://linear.app/ctxpipe/issue/CTX-1912)). It changes decision 2, and it adds to decisions 3 and 6. The Zulip twins stay as they are.

The CTO decided these points on 2026-12-01:

| Question | The CTO's answer |
| --- | --- |
| Which org replaces Zulip? | "Both in parallel" (Apache Flink and GitLab, built at the same time) |
| How does Jira data reach ctxpipe? | "Convert to Linear shape": the Jira issues are written in the shape of the ctxpipe Linear mirror, which ctxpipe already ingests. The baseline agent still reads Jira-shaped data. A Jira connector is a separate product decision. |
| What do the baseline's Jira and Confluence tools run against? | "Local mock server": a mock that serves the mirror in the Atlassian API shapes, as the GitHub twin does. |
| People in questions | "Use real public logins": the real public GitHub, GitLab and Apache logins stay. These orgs get no pseudonyms. |

- **The twins (decision 2).** The Flink twin holds the `apache/flink` family of repositories (the core, the Kubernetes operator, CDC, docker, shaded, and the active connectors), Jira FLINK, the cwiki FLINK space, and the dev@flink.apache.org list without the automatic `[jira]` notices. The GitLab twin holds about 10 projects of a few stage groups with real work across projects, their issues and epics, and the handbook design documents and ADRs that they link. Each twin has its own T, and at least six weeks of real activity after T give its tasks. The Flink T is 2026-09-15T00:00:00Z.
- **The ingest-model risk again (decision 6).** T is after the training cutoff (June 2026) of the Claude 5.5 models that we test. The ingest and hydrate models of production were released up to 2026-10-26, after the Flink T. As for the Zulip twin v2, we accept this risk for the new twins, because a T after 2026-10-26 leaves less than six weeks of activity for the tasks. The report states the risk.
- **One store of vendor JSON for each org.** The store holds what the vendor APIs return, frozen at T: Jira Server/DC REST v2, Confluence Server/DC REST, GitHub REST v3, and the Pony Mail API of the list archive. The ASF runs Jira and Confluence as Server/DC, so the Flink data is native. The GitLab twin translates its issues and epics to Jira JSON. It translates its handbook pages to Confluence JSON and its merge requests to GitHub pull request JSON. It rewrites each cross-reference to the form of the target system. Two kinds of readers read only the store:
  - the mocks of the arm `tools`: the GitHub twin, an Atlassian mock (Jira and Confluence), and a list archive tool;
  - the converters into the ctxpipe mirror shapes, which write the context repository of the CTX arm: GitHub to the GitHub mirror, Jira to the Linear mirror, Confluence to the Confluence mirror, and the mail threads to the Slack mirror.

  Thus both arms read the same snapshot, and only the access changes. The raw pulls stay beside the store, and only the freeze step and the task miner read them. The change that adds the shared layer also adds the store layout and the JSON shapes to the README of the runner (now `packages/orgbench/RUNNER.md`), with a check script that enforces them.
- **The Atlassian mock (decision 3).** The arm `tools` reads Jira and Confluence through an open-source Atlassian MCP server that takes a base URL, against the Atlassian mock. Thus the baseline uses a real client of the vendor API. The GitHub side stays as in the revision of 2026-12-01. The mail has no vendor MCP server. The arm reads it through the Pony Mail API of the list archive tool, as the Zulip arm reads its chat through the Zulip API. The preamble shape is the same in each arm.
- **Mock fidelity (decision 3).** For each mock, about 20 search queries run against the real public API (items before T) and against the mock. The report states the overlap, because the search quality of a mock decides how strong the baseline looks.
- **Links in the converted mirror.** The converters rewrite each link between sources into the form that the ctxpipe link resolver reads. These forms are a Linear URL and identifier for a Jira key, a Confluence `pageId` URL, a Slack permalink, and a GitHub URL. A team on those tools writes the same forms. The store keeps the vendor forms. This is a known bench choice. Jira reaches ctxpipe in the Linear shape (CTO decision), so the converters make the edges that the resolver reads. A real Jira customer needs a Jira connector to get the same edges. The result is honest only with this note.
- **The Jira scope of the Flink twin.** This is a known bench choice, as the Linear shape is. All of Jira FLINK is 40,606 issues: 286 MB of the 335 MB context repository, and a hydrate of about $21 and 4.5 hours. The Flink twin keeps a part of it: each issue updated at or after 2025-03-15 at T (5,474), and each older issue that one of those issues or a GitHub item of the store links (2,293). A link is an issue link, a sub-task, a parent, an epic link, or the key in the text. The key that only a wiki page or a mail thread names is not in the scope. Thus the store holds 7,767 issues, and the context repository is 79.8 MB. The freeze applies the rule once. The store, the Atlassian mock, the context repository and the fidelity replay read the same key set, and the replay limits the real Jira search to it. The task miner takes no gold record outside the scope. A full Jira (about $22 to hydrate) is a later scale step, not a part of this twin.
- **The scope of the GitLab twin.** This is a known bench choice, as the Jira scope of the Flink twin is. Without a token (CTO decision, 2026-12-05: the data is public), gitlab.com allows 60 requests an hour. Thus the twin keeps the delivery and Gitaly groups (Omnibus, the Helm charts, CNG, Gitaly, and `gitlab-org/gitlab` and the `gitlab-org` epics with three group labels): each item created on or after 2025-10-15 and updated on or after 2026-09-15, also after T. It also keeps each older item that a list item updated after T links (one hop; lead decision, 2026-12-07). A linked item with no change after T keeps only its first 30 discussions (`partial_discussions`); the task miner takes no gold from such an item. The store, the mocks and the context repository read the same items, so the cut is the same for both arms.
- **The Jira search of the Atlassian mock.** This is a known bench choice. The fidelity replay of 2026-12-02 (`store_fidelity.py`, 20 searches for each mock, on the store with the Jira scope) gives the mean overlap of the top 10 of each real result and its twin result, and the mean ratio of the totals (twin to real): Jira 0.665 and 1.55, Confluence 0.633 and 1.12, mail 0.86 and 3.58, GitHub 0.437 and 1.08. The overlap of each search is in `packages/orgbench/RUNNER.md` (Fidelity). Also on 2026-12-02, the gold-source replay sent each search of the 117 `tools` runs on the 39 Flink dev tasks to the real public APIs and to the twin. A gold record that a search of its own run showed: real 217, twin 230 of 405. For Jira: real 87, twin 101 of 147. The `text ~` match of the mock is looser than the real Jira match, and the real Jira holds more issues than the scoped store, so a real result page holds more other issues. Wiki, mail and GitHub match closely (real 51, 48 and 31; twin 52, 48 and 29). Thus the twin helps the baseline, and a ctxpipe gain can only show smaller than it is. The mock stays as it is.
- **Freeze rules (decision 6).** An item created after T, and a comment, review or message after T, is not in the store. Only two histories hold the old text of a body: the Jira changelog holds the old description, and the Confluence versions hold the old page. A description or a page edited after T is rolled back from that history. Each other body or comment that was edited after T is left out, as in the Zulip twin. This includes a Jira comment, a GitHub body and a GitLab body. State fields take their values at T. No git commit after T is in a checkout.
- **Licenses** (changed on 2026-12-12). The context repositories are private (`ctxpipe-ai/orgbench-<org>-context`). Their content and the stores are public as release archives, with no request to the ASF. No file, diff or patch of the `ee/` folder of GitLab is in an archive. 12 public review comments on files of that folder quote some lines of code.
- **Tasks (decisions 4 and 5).** The tasks are decision trails across sources and repositories, mined from real activity after T. Each task needs two kinds of source or two repositories, and each gold source holds a claim that the others do not. A task stays only when its gold-context run beats its checkout-only run by 0.2 or more. The target is 40 tasks or more for each org, split into dev, holdout and sealed.

## Revision (2026-12-01): the primary comparator is the repositories and the source tools

The CTO (2026-12-01): "the ideal baseline we would want to compare would be repo + mcp/cli tools to get the context. Not plain files"

B1+ gives the agent the context repo of ctxpipe as files: each issue, pull request and chat topic, already collected and converted to clean Markdown. Thus a comparison with B1+ measures only the retrieval of ctxpipe against grep on data that ctxpipe prepared. A team without ctxpipe has its code checkouts and the vendor tools of each source system. This revision changes decision 3:

- **The arm `tools` is the primary comparator.** Its workspace holds the org repositories at T, as in B1+, and no file of the context repo. The issues and the pull requests come from the official GitHub MCP server (`github/github-mcp-server`, a pinned release, read-only, the tools of its issue and pull request toolsets that read). The chat comes from the Zulip REST API with `curl`, the access that the Zulip API documentation shows. Each tool keeps its own vendor guidance: the tool descriptions and the server instructions of the GitHub MCP server, and a pointer to the Zulip API documentation in the preamble. B1+ stays as a secondary arm.
- **A source twin serves the snapshot in the vendor's shape.** Each trial has a small service (`source_twin.py`) that reads the frozen context repo at the SHA of B1+ and answers as GitHub Enterprise (`/api/v3` REST: issues, pull requests, comments, reviews, review comments, changed files and issue search; `/api/graphql`: the review threads that the MCP server reads) and as a Zulip server (`/api/v1`: channels, topics, and messages with narrows and full-text search). The content is the content of B1+, so only the access changes. The search is near the vendor search: GitHub issue search takes the common qualifiers and gives the AND of the stemmed words over the title, the body and the comments, in best-match order; Zulip search gives the AND of the stemmed words over the text and the topic of a message. The twin does not serve what the Markdown does not hold: the diff of a pull request, reactions, timeline events, and code search (the code is in the workspace).
- **Time-clean (decision 6).** No service of the arm reaches `github.com` or `chat.zulip.org`. The twin makes no outgoing request, and the MCP server calls only its GitHub host, the twin. The egress allowlist of the agent adds only the MCP server and the twin.
- **The raw API data was not kept.** The corpus steps wrote only the Markdown, and the cache of the task miner holds only the reads of the task events after T. The twin builds the vendor JSON from the Markdown, with the pseudonyms of the context repo as the logins and the names. A new mine of the raw JSON is not necessary for this arm. It would cost about 50,000 GitHub requests (each issue and pull request with its comments, reviews and review comments: more than 10 hours at 5,000 requests an hour), a new cut of each edit and comment after T, and a new pseudonym step.
- **Cache and fairness.** The arm has no ctxpipe MCP, so it is a baseline arm and uses the cache as B1+ does. The key also holds the hash of the twin and of its Compose file. The harness, the model, the preamble shape, the budgets and the snapshot are those of the other arms.

## Revision (2026-11-29): Claude calls use the BYOK key, and a generation compares N candidates

- **BYOK (a requirement of the CTO).** Each Claude call of OrgBench uses the Anthropic key of the account in OpenRouter (BYOK). The model gateway of a run sends each Claude request only to Anthropic, with no fallback. The host steps (the drafter, the panels, the probe and the judge) send a Claude call only to Anthropic, also when the provider allowlist of production does not hold Anthropic. OpenRouter lists no ZDR endpoint of Anthropic, so these calls have no ZDR filter; they keep `data_collection: "deny"`, and the BYOK call runs under the terms of the account with Anthropic. The other models keep the provider block of [ADR-070](ADR-070-model-calls-go-only-to-trusted-providers.md). The allowlist of production does not change. After each run, the runner reads the OpenRouter generation record of each Claude answer, and it stops the batch when one did not come from Anthropic with the BYOK key.
- **Generations (decision 9).** One batch runs N candidate builds (git refs) and the kept build, each a backend of the local bench stack on the same hydrated store, on the same tasks and trials, at most four agents at a time. The keep rule compares each candidate with the kept build. The top two candidates go to the holdout split for confirmation. A diagnostic arm can run the kept build with Claude Code tool search off; it has no verdict.

## Revision (2026-11-28): snapshot v2 of the Zulip twin, the org rule and the probe tag

The first task set (T = 2026-11-01) had only 9 tasks ([CTX-1664](https://linear.app/ctxpipe/issue/CTX-1664)). The lead changed these rules, with the standing direction of the CTO to decide and act. This revision replaces the parts of decisions 4, 5 and 6 that it names.

- **A new T (decision 6).** The Zulip twin v2 has T = 2026-08-01T00:00:00Z. T is after the training cutoff (June 2026) of the Claude 5.5 models that we test. The window of the task events is (T, 2026-11-28]. The v1 snapshot stays frozen, as the tag `orgbench-zulip-v1` of the context repo.
- **An accepted risk (decision 6).** The ingest and hydrate models of production were released up to 2026-10-26, after T. Their training data can hold Zulip activity after T. Thus the ingest output of the CTX arm can hold a post-T fact that the snapshot does not. The memorization probe does not test the ingest models. We accept this risk for v2. The report states it, and a later twin with a T after the release of each ingest model removes it.
- **The org rule (replaces decision 5).** The gold evidence of a task must lie outside the code of the one repository that the task is about: in another repository, or in an issue, a pull request, a chat topic or a documentation page. One decision record, guideline page or chat topic is enough. A T12 control stays in one repository by design, and a T11 task has no gold.
- **The probe (decision 4).** The memorization probe drops a task only when its recall of the gold is 0.5 or more. A task with a lower recall above 0 stays, with `probe_hit = true`, and the report shows that stratum.

## Context

[ADR-069](ADR-069-knowledge-plane-evals-and-rollout.md) measures retrieval: questions in, ranked units out. It does not measure an agent that works with the ctxpipe MCP in a real harness. [ADR-051](ADR-051-mcp-read-surface.md) asks for "tests and evals for each tool". The MCPJam suite (`apps/backend/evals/mcp/`) was to supply the evals. It has 22 cases in an emulated model loop on synthetic fixture orgs. Its `baseline.json` is null, and its runs have failed since 2026-10-20 ([CTX-1045](https://linear.app/ctxpipe/issue/CTX-1045)).

Public results and one internal eval show these facts:

- No public benchmark has tasks that need discovery across tens or hundreds of repositories.
- No public benchmark has code work that depends on knowledge that is not code, for example a chat decision, a ticket, or an RFC.
- "All sources as local files + grep" is a strong baseline in three independent results. In one, the files beat the vendor's MCP. In another, files and a read-only CLI beat MCP tools by 7.85 points with about 21% fewer tokens. Independent work often shows no gain or a loss from a context MCP on fixes in one repository.
- Agents often do not call the tool. In one study, 58% of the trials never called it.
- A pass@1 of one run moves 2 to 6 points between runs. A change of the harness version alone moved one model by 2.3 points.
- An internal partner eval showed a gain only for Sonnet, and only on questions across repositories. Opus had no gain. Haiku had no gain, because 14% of its calls failed our argument schema.

We must know whether ctxpipe helps a real agent on org-scale work, where it helps, and what it costs. We must also have a signal that we can climb.

## Decision

1. **Three levels.**
   - **L0, retrieval:** the evals of ADR-069 (recall, nDCG, a correct "no answer"). L0 is the main climb signal, because it is cheap and has low noise.
   - **L2, agent tasks:** a production harness in a container, on an org twin. The run varies the arm, the model and the trial. L2 is the benchmark, and it is the guard and the truth check of the climb.
   - **L3, external:** a 20-task set of CodeScaleBench on repository sets of medium size. It is a sanity check only, because its gold answers are public.
   - There is no tool-surface level (L1). Tool choice and argument errors come from the L2 transcripts and the MCP spans.
2. **Org twins.** A twin is a public org at a frozen snapshot: its repositories, its issues and pull requests, its doc, RFC and ADR repositories, and its chat as Markdown. Zulip is the first twin. A scale sweep runs the same tasks with 5, 50 and 200 repositories (distractor repositories from other public orgs fill the gap).
3. **Arms.** Only the context arm changes in a comparison. The harness version, the model, the preamble shape, the budgets and the snapshot stay the same.
   - **`tools` is the primary comparator** (revision 2026-12-01): all org repositories at T in the workspace, and the vendor tools of each source system (the GitHub MCP server, the Zulip API) on a source twin of the snapshot.
   - **B1+ is a secondary comparator** (it was the primary one until 2026-12-01): all org repositories at T, plus the docs, issues and chat as Markdown, in the workspace. The comparator is not "no context", because files + grep is the strong baseline that the evidence shows. A loss to B1+ is product information.
   - **CTX:** an empty workspace (or the one repository of the task) and the ctxpipe MCP.
   - **ORACLE:** the gold context in the prompt, 1 trial. It calibrates the task and shows the headroom.
   - Each competitor arm gets its own vendor guidance.
   - Every arm gets the same neutral preamble shape. The preamble of B1+ tells where the files are. An egress allowlist blocks web tools. The harness version is pinned. The run reports its concurrency, and the CTX concurrency stays at the level of a real customer team.
4. **Natural tasks.**
   - The task text comes from what people really asked after T: issues, chat threads and pull request threads.
   - We remove only direct leaks: ids, titles and gold paths.
   - **The BM25 leak lint of the ADR-069 question set does not apply to agent tasks** (the rule "No words of the gold" in [`apps/backend/evals/knowledge/README.md`](../../../apps/backend/evals/knowledge/README.md)). That lint removes exactly the questions that grep answers well, so it builds a ctxpipe win into the benchmark. Each task has a `lexical_hook` field (yes or no), and the report shows that stratum.
   - A memorization probe drops a task when the model names the answer from the prompt alone.
5. **Org-scale tasks: two sources or more.** The gold evidence of each task spans two sources or more, or two repositories or more. A task that does not is tagged as a control (for example the harm control in one repository).
6. **Time-clean snapshot.**
   - The snapshot is frozen at T.
   - T is after the training cutoff of each model that we test **and** of each ingest model.
   - The bench org has no live sync.
   - We filter out issue and chat bodies that were edited after T, and strip git history after T.
   - A task records `answerable_at_T`. Freshness tasks, where it is "no", are a separate family.
7. **The arm's own service errors are failures.** A 5xx, a 429 or a timeout of the arm's own service counts as a failure of that arm. Only model API errors and harness crashes are retried as infrastructure errors. The report gives both numbers. A competitor arm uses the same rule.
8. **Grading and judging.**
   - Machine grading comes first: tests, set-F1 against mined keys, and linters.
   - The judge panel grades only claims rubrics. It has three model families and never only the family under test ([ADR-063](ADR-063-visual-critic-decides-with-jev.md), [ADR-069](ADR-069-knowledge-plane-evals-and-rollout.md)). Jev is never a judge.
   - Before the panel judges, citations are normalized to source URLs, and the arm is blinded.
   - The judge is calibrated against about 100 human labels, and again when a judge model changes.
   - Each grader passes a calibration triad: a null answer scores 0.1 or less, the gold answer 0.9 or more, and a keyword dump 0.5 or less. A task with an ORACLE pass rate of 0% is broken.
   - A grader change is applied with `rescore`, with no model calls.
9. **Keep rule.** A change of the product that an agent can feel is kept when both conditions are true:
   - it wins at L0 (hold-out recall or nDCG), or on an L2 process metric (argument errors, tool adoption);
   - at L2 it is non-inferior on success, cost and harm. A margin for each metric is set before the run. The confidence bound of each metric must exclude a loss that is larger than its margin. An inconclusive result does not keep the change.

   The reason is power. Tasks are in the 30–70% band. The minimum detectable effect is then about 40 points at 20 tasks × 1 trial and about 10 points at 120 × 3. At a full release with 5 trials, it is about 5–7 points. L2 cannot find the small wins of one climb step. Continuous scores, the B1+ score as a covariate (CUPED), and a re-run of only the tasks that called the changed tool make the minimum detectable effect smaller. A large L2 win is confirmed at release size before we make a claim.
10. **Harbor is the only runner. MCPJam is removed (D1).**
    - Harbor runs production CLIs in a container for each task, with test-based verifiers and remote HTTP MCP servers with headers. CodeScaleBench and SlackBench run on it, and its task format is public. We use the stock Harbor `claude-code` agent with native `mcp_servers`.
    - MCPJam (code read at commit `82a6acb`) does not fit:
      - Its real harnesses run only in the hosted E2B path and the local-native path. Both are behind feature flags in a limited rollout. The local CLI and the SDK runner are emulated only.
      - It relays the MCP calls of Codex and OpenCode through MCPJam, not through the vendor's own client. That is not fair to those arms.
      - It has no repository or task fixture, and it does not grade the workspace.
      - Its eval runner is under an Enterprise license. Each SDK and CLI run needs an MCPJam credential and is metered for each iteration, also with our own model keys. Hosted runs have at most 10 iterations and 2 concurrent runs for each org.
    - [CTX-1663](https://linear.app/ctxpipe/issue/CTX-1663) removes `apps/backend/evals/mcp/`, `@mcpjam/sdk`, its workflow and its checks. Our analyzer gets the tool-call checks from transcripts and MCP spans, and it copies the paired comparison design of MCPJam. A plain MCP SDK client test replaces the MCPJam conformance test where other tests do not cover the protocol.
    - We do not rebuild the CodeScaleBench `configs/`.
11. **Spend: caps and campaigns on demand (D3).**
    - No run has a schedule: no daily, weekly or monthly run.
    - A climb is a campaign of generations. It runs when the benchmark is ready, and again when a significant change is worth a climb. A public release is also on demand.
    - Climb generations use Haiku 5.5, campaign end checks and releases use Sonnet 5.5, and Opus 5.5 runs only on a small hold-out sample. Baseline arms are cached by task, snapshot, harness version, model and arm config. A B1+ sentinel of 10 to 20 tasks in each batch refreshes the cache when it drifts.
    - Each run has a spend cap. The first caps are estimates: $2 for the spike, $80 for the first baseline, $5–20 for a climb generation, $20 for a campaign end check, and $100 for a public release. The spike measures the real cost. When a run does not fit its cap, we cut tasks or trials, not the cap.
    - Runs go through `factory eval bench:*` on the host, as for ADR-069.
12. **Publication (D2).**
    - The tasks, the runner, the graders, the data and the report format are public, in `packages/orgbench` (revision 2026-12-12). The factory adds the cache, the spend caps and the gate.
    - A sealed test split and one held-out twin stay private and run only at a release. The results of the sealed split are aggregates only.
    - A competitor result has a date and runs again at each release.
    - The terms of a vendor do not stop the publication of its result (revision 2026-12-12; until then, such a result was withheld).
    - No full transcript is public. The receipts are the public record of each run.
13. **CTO decisions (2026-11-25).** D1 is decision 10, D2 is decision 12, and D3 is decision 11.
    - **D2, reason:** the CTO's position is that a comparison is not a use of the service to build a competing service.
    - **D4, production:** the CTX arm runs on a bench org in production for baselines and releases. Production cannot serve an unmerged candidate, so a candidate runs on a local stack. For a candidate, freeze the context repo, hydrate it into the candidate build, and point the harness at the local MCP.
    - **D5, retrieval backend:** every CTX run uses only the ClickHouse + Jev knowledge plane (the `knowledge_plane` path of ADR-066 to ADR-069). OrgBench ignores the FalkorDB-backed retrieval completely: it is not an arm and not a baseline. **A run that touches FalkorDB is invalid.**
14. **Credentials of the CTX arm.** Public twin text can contain a prompt injection. Thus:
    - The CTX arm uses only a read-scope key. The org set of its grant ([ADR-051](ADR-051-mcp-read-surface.md)) is only the bench org.
    - The key belongs to a bench user that is a member of no other org.
    - Arm configs read the key from the environment. No published config or receipt holds a key.
    - Published artifacts hold no transcripts (revision 2026-12-12).
    - Each published file passes the secret scan before upload: the secret scrub of [ADR-072](ADR-072-scrub-secrets-before-every-model-call.md) and a scan for the shapes of a key (`packages/orgbench/runner/publish.py`).
    - No key rotation is needed for a publication.

## Consequences

- ADR-051's requirement of evals for each tool is met by the L2 transcripts and MCP spans, not by a separate tool-level suite.
- The first results can show that B1+ beats CTX on a small org. The scale sweep shows where files + grep stops working, and the report shows each stratum.
- L2 is too noisy to steer small steps. L0 and the L2 process metrics steer, and L2 guards with non-inferiority. A public claim needs a release-size run.
- The benchmark is the package `packages/orgbench` of this public repository. Only the parts that import the backend are in `apps/backend/evals/bench/`.
- A competitor arm can need a headless login that the vendor does not supply. That arm waits.
- Tasks age as models train on newer data. A refresh before each campaign mines new tasks after a new T and retires old tasks.

## Alternatives considered

- **MCPJam as the runner:** rejected (decision 10).
- **The CodeScaleBench `configs/` rebuild:** rejected. The public `configs/` are not complete, and its MCP arm has a tuned preamble that the baseline arm does not have.
- **"No context" as the primary comparator:** rejected. It overstates the gain, because files + grep is the strong baseline.
- **The BM25 leak lint on agent tasks:** rejected (decision 4).
- **Scheduled runs:** rejected by the CTO (D3).
- **A FalkorDB arm:** rejected by the CTO (D5).
