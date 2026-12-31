<p align="center">
  <img src="./apps/docs/public/ctxpipe-logo-readme.png" alt="ctx|" width="336" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f766e.svg" alt="License: MIT" /></a>
  <a href="https://x.com/ctxpipe"><img src="https://img.shields.io/badge/@ctxpipe-555555.svg?logo=x&logoColor=white" alt="Follow @ctxpipe on X" /></a>
  <a href="https://ctxpipe.ai/discord"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg?logo=discord&logoColor=white" alt="Chat: Discord" /></a>
</p>

<h1 align="center">One knowledge base for your coding agents</h1>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a> ·
  <a href="https://docs.ctxpipe.ai">Docs</a> ·
  <a href="https://www.ctxpipe.ai/blog/orgbench">OrgBench</a> ·
  <a href="https://www.ctxpipe.ai/request-hosted-access">Request hosted access</a>
</p>

To deploy ctxpipe to your own AWS account with an AI coding agent, give the
agent the runbook [Deploy ctxpipe to AWS with an agent](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-agent).

ctxpipe connects your code to the tickets, docs, and discussions behind it.
It keeps that knowledge current as linked Markdown in **a Git repository
your team owns**.

**Agents read through MCP and write through Git.** They can trace a
decision across repositories, cite the source, and propose a correction
in a pull request.

<p align="center">
  <picture>
    <source media="(max-width: 700px)" srcset="./.github/assets/workspace-mobile.png" />
    <img src="./.github/assets/workspace.png" width="1030" alt="The diff replaces a manual deployment step with an automatic deployment after merge. The Create PR button is above the diff." />
  </picture>
  <br>
  <em>Workspace diff · Sample release guide edit</em><br>
  <a href="https://www.ctxpipe.ai/#in-action">Watch the product tour</a>
</p>

## Knowledge management for software factories

1. **Choose the sources.** Create a [Workspace](https://docs.ctxpipe.ai/docs/workspaces)
   in your GitHub organization. Link code repositories and
   [select what to include](https://docs.ctxpipe.ai/docs/connections),
   such as Linear tickets, Confluence pages, and PagerDuty incidents.
2. **Keep the knowledge current.** When the tracked branch changes,
   ctxpipe checks the code and updates the Markdown in the Workspace
   repository. Each job makes one commit. You can inspect or revert it.
3. **Trace a decision.** Claude Code, Codex, and Cursor search the same
   Workspace with [read-only MCP tools](https://docs.ctxpipe.ai/docs/mcp/use-from-your-agent).
   Search results include the file, commit, and line range.
4. **Propose an edit.** Give your agent Git access to the Workspace
   repository. It can edit [knowledge files](https://docs.ctxpipe.ai/docs/workspaces/knowledge-files)
   on a branch and open a pull request. In [Workspace chat](https://docs.ctxpipe.ai/docs/workspaces/chat#publish-with-a-pull-request),
   the agent works on a branch for each conversation. Select **Create PR**
   to open the pull request.

Review the diff and merge it as you would a code change. After ctxpipe
indexes the new commit, other agents can find the update.
**You keep the files, source links, and Git history** even if you stop
the service.

## OrgBench measures how agents trace decisions

We built and funded [OrgBench](https://www.ctxpipe.ai/blog/orgbench)
to test our own product. We kept 17 questions about Apache Flink and
GitLab for the final test.

Claude Code used the same model, code, and budget in both setups.
It could search each system separately or search across them with ctxpipe.
Only the separate tools could see open pull and merge requests.

<p align="center">
  <a href="https://www.ctxpipe.ai/blog/orgbench#questions"><img src="./.github/assets/ctxpipe-orgbench.svg" width="640" alt="Mean score change with ctxpipe versus separate tools. Higher on all 10 Flink questions. On GitLab, 4 higher, 1 tie, and 2 lower." /></a>
</p>

Claude Code averaged **0.763 with ctxpipe** and **0.621 with separate
tools**. Each bar shows the difference for one question, over three runs
per setup. Scores range from 0 to 1. Correct claims and citations each
count for half.

**Most of the gain came from Flink.** One question tested why a design
proposal singled out MySQL. During a snapshot, Flink can save checkpoints
less often to copy data faster. For live changes, low latency matters.
All three answers with ctxpipe explained that trade-off. None of the
three with separate tools did.
[Read the six answers](https://www.ctxpipe.ai/blog/orgbench#example).

**GitLab alone showed no clear difference.** On the GitLab Runner
question, Claude Code cited fewer of the required sources with ctxpipe.
A [separate test on pytest-dev](packages/orgbench/README.md#results)
also showed no clear difference. All eight questions used GitHub alone.

[All 17 questions](https://www.ctxpipe.ai/blog/orgbench#questions) ·
[Run records](packages/orgbench/receipts) ·
[Limits](packages/orgbench/DATASET.md#known-limits) ·
[Try OrgBench](packages/orgbench/YOUR-ORG.md)

## Get started

- **Self-host the open-source core.** Try [Docker Compose](https://docs.ctxpipe.ai/docs/self-hosting/deployment/docker)
  or deploy with [AWS CDK](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws)
  ([with an agent](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-agent)).
  Your deployment sends model requests directly to the provider you choose.
  Check [production readiness](https://docs.ctxpipe.ai/docs/self-hosting/production-readiness)
  before you use it in production.
- **Use hosted ctxpipe.** [Request hosted access](https://www.ctxpipe.ai/request-hosted-access)
  or [book a demo](https://cal.com/ctxpipe/30min). Review
  [hosted security](https://docs.ctxpipe.ai/docs/resources/security) and
  [data and privacy](https://docs.ctxpipe.ai/docs/resources/data-processing).

### Search from a terminal

After you create a Workspace, authorize the [CLI](https://docs.ctxpipe.ai/docs/mcp/cli) and search for a decision.

```sh
npm install --global --ignore-scripts ctxpipe
ctxpipe auth login --mcp
ctxpipe workspaces
ctxpipe search "Why did we change the retry policy?"
```

Use `ctxpipe read -- "$ref"` with a ref from the results. Keep the ref in a quoted variable. Put `--json` before `--` for scripts.

### Connect your coding agent

Create a Workspace and link a code repository. For
[hosted ctxpipe](https://docs.ctxpipe.ai/docs/getting-started/quickstart),
run this command in that repository.

```sh
npx ctxpipe init
```

If you [self-host](https://docs.ctxpipe.ai/docs/self-hosting/quickstart),
add `--base-url` followed by your deployment URL.
The [CLI](packages/cli/README.md) shows the proposed changes before it
writes your [agent configuration](https://docs.ctxpipe.ai/docs/mcp/mcp-docs).

Open a recent pull request and ask your agent for the evidence.

> Find the decision behind this change. Show me the code that implements
> it and the ticket that explains why. Tell me if the sources disagree.

### Keep corrections in one repository

Correct an agent once, and keep the correction for the next one.
[Local memory](https://docs.ctxpipe.ai/docs/mcp/local-memory) is part of the
CLI. It needs no ctxpipe account or server.

```sh
npx ctxpipe memory init
```

Hooks in Claude Code, Codex, Cursor and
[other agents](https://docs.ctxpipe.ai/docs/local-memory/agents#what-each-agent-gets)
save a possible rule on your computer. An agent
[reviews it](https://docs.ctxpipe.ai/docs/local-memory/capture#review-a-candidate)
when you ask or on a schedule. It writes each accepted rule as Markdown in
`.ai/memory/`, so you can review and merge it like code.

## Work with us

To report a missing source or a wrong answer, [open an issue](https://github.com/ctxpipe-ai/ctxpipe/issues)
with a public example, or [talk to us on Discord](https://www.ctxpipe.ai/discord).
Use only public code and records in your report.

[Contributing](CONTRIBUTING.md) · [Open-source guide](https://docs.ctxpipe.ai/docs/resources/open-source) ·
[MIT license](LICENSE)
