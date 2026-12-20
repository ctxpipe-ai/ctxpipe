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
  <a href="https://www.ctxpipe.ai/early-access">Hosted access</a>
</p>

**Why did we build it this way?** The design doc describes the plan.
The code shows what shipped. A single comment on a closed pull request
can explain why the two differ.

ctxpipe links your code to the tickets, docs, and discussions behind it.
It keeps that knowledge current as Markdown in **a Git repository you own**.
Claude Code, Codex, and Cursor can cite the original decision. Your team
can review and correct what the agents read.

## How ctxpipe works

1. **Choose the sources.** A [Workspace](https://docs.ctxpipe.ai/docs/workspaces)
   is a Git repository in your GitHub organization. Link your code and
   [select what to include](https://docs.ctxpipe.ai/docs/connections),
   such as Linear tickets, Confluence pages, and PagerDuty incidents.
2. **Review the changes.** When the tracked branch of a linked GitHub
   repository changes, ctxpipe updates the Markdown. Each job makes
   one commit. You can inspect the diff, revert it, or protect your notes
   from automatic edits.
3. **Connect your agents.** Claude Code, Codex, Cursor, and other agents
   search the Workspace through one [read-only MCP server](https://docs.ctxpipe.ai/docs/mcp/use-from-your-agent).
   Search results include the file, commit, and line range. Your agent uses
   its own model to answer.

**You keep the repository.** Clone it to get the files, source links, and
full history. You can still use them if you stop using ctxpipe.

## Can an agent trace a decision?

We built and funded [OrgBench](https://www.ctxpipe.ai/blog/orgbench)
to test our own product. We kept 17 questions about Apache Flink and
GitLab for the final test.

Claude Code (Sonnet 5.5) had the same code and budget in both setups.
It could search each system separately or search across them with ctxpipe.
Only the separate tools could see open pull and merge requests.

<p align="center">
  <a href="https://www.ctxpipe.ai/blog/orgbench#questions"><img src="./.github/assets/ctxpipe-orgbench.svg" width="640" alt="Mean score change with ctxpipe versus separate tools. Higher on all 10 Flink questions. On GitLab, 4 higher, 1 tie, and 2 lower." /></a>
</p>

Claude Code averaged **0.763 with ctxpipe** and **0.621 with separate
tools**. Each bar shows the difference for one question, over three runs
per setup. Scores range from 0 to 1. Correct claims and citations each
count for half.

**Most of the gain came from Flink.** Why does Flink need to know when
a MySQL snapshot finishes? The Jira ticket describes the bug. The design
page explains when to change the checkpoint frequency. Claude Code missed
that page in all three attempts with separate tools. With ctxpipe, it
found the page every time. [Read the six answers](https://www.ctxpipe.ai/blog/orgbench#example).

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
  or deploy with [AWS CDK](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws).
  Your deployment sends model requests directly to the provider you choose.
  Check [production readiness](https://docs.ctxpipe.ai/docs/self-hosting/production-readiness)
  before you use it in production.
- **Use hosted ctxpipe.** [Request early access](https://www.ctxpipe.ai/early-access)
  or [book a demo](https://cal.com/ctxpipe/30min). See
  [what we read, store, and send to model providers](https://docs.ctxpipe.ai/docs/resources/data-processing).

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

For [local memory](https://docs.ctxpipe.ai/docs/mcp/local-memory) in one
repository without a server, run `npx ctxpipe memory init`.

## Work with us

Did you find a missing source or a wrong answer? [Open an issue](https://github.com/ctxpipe-ai/ctxpipe/issues)
with a public example, or [talk to us on Discord](https://www.ctxpipe.ai/discord).
Keep private code and records out of public reports.

[Contributing](CONTRIBUTING.md) · [Open-source guide](https://docs.ctxpipe.ai/docs/resources/open-source) ·
[MIT license](LICENSE)
