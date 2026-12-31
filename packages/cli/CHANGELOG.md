# ctxpipe

## 1.1.0

### Features

- 26a343b: **CLI:** Search Workspace knowledge and code from the terminal. Open sources, follow links and use JSON results in scripts.

## 1.0.0

**ctxpipe CLI 1.0.0.** The `ctxpipe` CLI connects your coding agents to ctxpipe, and it keeps the rules of your team in your repository. `ctxpipe init` sets up the MCP server of ctxpipe in the agent hosts that you use. The memory kit finds the rules and corrections that you give your agents and keeps them as candidates. When you or a review agent accept a candidate, it goes into `.ai/memory` as a normal change that people review. Before a task, the agents in the repository read the rules that fit it. With 1.0, the CLI can also set up, deploy and verify a self-hosted ctxpipe on AWS.

This is the first release on npm after 0.5.1. Version 0.5.2 was not published, so its changes are in this release too.

**Highlights**

- **A small model judges capture, through your own login.** In Claude Code and Codex, a small model judges your messages in the background. It runs through your own `claude` or `codex` command and login, so it needs no API key, and it gets no tools.
- **Only rules and corrections.** Only your own statements of a rule or a correction become candidates. The talk around them, the agent replies and the tool output do not.
- **More agent hosts.** `memory init` installs capture for Gemini CLI, Antigravity and Cline, and capture works on OpenCode 2.x again. Devin captures through the Claude Code hooks. In a host other than Claude Code and Codex, capture looks for fixed phrases and uses no model, so it finds fewer rules.
- **Agents read the rules first.** The memory instructions tell the agent to list the lesson headings before a task, and to read each rule that fits.
- **Old setups upgrade.** A re-run of `memory init` moves a setup from a CLI version between 0.2.0 and 0.5.1 to the current layout.
- **Self-hosting that an agent can run.** `ctxpipe aws init` writes a CDK app for `@ctxpipe/aws-cdk` 4.0.0, `doctor` finds each known blocker, `deploy` deploys the app, and `verify` proves that the deploy works. Each command gives a result that an agent can read.

**Breaking changes**

- The CLI needs Node.js 22.12 or newer.
- `ctxpipe doctor mcp --json`: each check has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. The package exports these checks as `ctxpipe/checks`.
- `ctxpipe init` and `ctxpipe mcp add` write the `/mcp` URL without the `?orgSlug=` query. A tool call selects its organization with the argument `org` when the connection reads more than one organization.

**Upgrading from 0.5.1**

1. Install Node.js 22.12 or newer.
2. In each repository that uses the memory kit, run `npx ctxpipe memory init` again. It moves the setup to the current layout and installs the current capture hooks.
3. Optional: run `npx ctxpipe mcp add` again to remove the `?orgSlug=` query from an MCP config that an older CLI wrote.
4. If a script reads `ctxpipe doctor mcp --json`, read the new check fields.

### Features

- **Breaking:** fadbab0: **MCP:** The package exports the target checks of a ctxpipe deploy as `ctxpipe/checks`. `ctxpipe doctor mcp` runs them: the status, the UI, the OAuth metadata, the authorization server, the MCP challenge and the OpenAPI spec, and with `CTXPIPE_API_KEY` an MCP read. Each check in the `--json` output has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. The README names the official MCP Inspector for authenticated checks.
- beff247: **AWS:** `ctxpipe aws deploy --yes` runs `ctxpipe aws doctor`, stops on a blocker, does the fixes that it can (the SES identity, `cdk bootstrap`, and a certificate with the DNS records for your DNS admin), and runs `cdk deploy`. When the deploy fails, it reads the failed stack events and tasks before the rollback removes them, and names the doctor check of each known cause.
- 682f8d2: **AWS:** `ctxpipe aws doctor` finds each known blocker before a deploy and gives the fix, with no change in the account. Put the key of the decision model in the secret that it names yourself, in your own terminal or in the AWS console, never in a command that an agent runs.
- dce2b12: **AWS:** `ctxpipe aws init` writes a CDK app that deploys ctxpipe to your AWS account with `@ctxpipe/aws-cdk` 4.0.0, also into a VPC, with a certificate and with allowed CIDRs that you give (`--vpc-id`, `--private-subnet-ids`, `--certificate-arn`, `--allowed-cidrs`). Give the decision model of the knowledge plane with `--decision-provider` (`openai`, `gemini` or `openrouter`), and optionally `--decision-model` and `--decision-base-url`.
- 2868f2d: **AWS:** `ctxpipe aws verify` proves that an AWS deploy works, with read calls only. It checks the stack, the ECS services, the knowledge store, SES, and the target checks of `ctxpipe/checks`, and it ends with the next steps for the person.
- ec35928: **Memory:** In Claude Code and Codex, memory capture judges your messages with a small model in the background. The model runs through your own `claude` or `codex` command and login, so it needs no API key. The call has no tools, and the judge never blocks a turn. The judge reads only your messages and the end of each reply, which hooks keep in a private inbox. It keeps a stated rule, a repeated correction of an agent habit, and a lasting decision that you give as a short answer. Other agents, and a session that changes the model provider, use the rule cues, and `memory doctor` names the reason.
- 8973ff0: **Memory:** `memory init --agents` installs capture and the memory instructions for Gemini CLI (`gemini`), Antigravity (`antigravity`) and Cline (`cline`). `ctxpipe init` writes the ctxpipe MCP server for Gemini CLI and Antigravity, and prints the steps for Cline.

### Improvements

- **Breaking:** f4fb38b: **CLI:** The CLI needs Node.js 22.12 or newer.
- **Breaking:** 7f886a8: **MCP:** `ctxpipe init` and `ctxpipe mcp add` write the generic `/mcp` URL without the `?orgSlug=` query, because the server ignores that query. A tool call selects its organization with the argument `org` when the connection reads more than one organization. Run `ctxpipe mcp add` again to remove the query from an MCP config that an older CLI wrote.
- cc45a95: **Memory:** Capture no longer adds a turn at the end of an agent turn. `memory capture digest` prints each open repository candidate as one ready line, and `memory status` and `memory doctor` show the count of open candidates.
- e8b018e: **Memory:** Capture sends a personal preference ("don't ask me …", "tell me when …") to a private file, not to `.ai/memory`. No agent writes it to your user instructions, because a prompt can hold text from an issue or a record that no person wrote. The digest gives only the count and the path of the file, and you open the file yourself.
- e7bfe45: **Memory:** Only your own prompts that state a rule or correct the agent become candidates. Agent replies, tool output, and messages that an orchestrator relays from another agent do not become candidates. Capture skips a cue in a code fence, a quote or a question, a statement for now only, and a repeated run of a scheduled agent. `memory init` removes the tool hooks and the old Stop follow-up of older versions, and capture no longer writes the daily `events/` log.
- 617a872: **Memory:** The memory instructions tell the agent to list the lesson headings (`grep '^### ' .ai/memory/lessons-learned.md`) before a non-trivial task, and to read each rule that fits. The `capture-lesson` skill writes each heading as the rule, and sends a rule for one component to a doc of that component. `memory doctor` warns when the `AGENTS.md` files of one session come near 32 KiB, the size that Codex reads.
- 0bfc3ad: **Memory:** `memory init` keeps the memory instructions in one file, `.agents/rules/ai-memory.md`, with a plain `## Local memory (ctxpipe)` section in each instruction file and no comment markers. It lists only the changes that it makes, and it does not write over a JSON settings file that is not valid JSON. The new option `--capture-script <path>` runs the hooks and the capture commands through a script of the repository, for example to pin the CLI version.
- a6b699f: **Memory:** `memory init` turns off Claude Code auto memory and Codex memories in the repository, so that `.ai/memory` is the one agent memory. With `--scope user` or `both`, it also does this in your user settings, and it sets the Claude Code setting that loads `AGENTS.md`. It keeps a value that you set. `--keep-host-memory` keeps the host memory on, and `--keep-claude-instruction-files` skips the `AGENTS.md` setting.
- 788cac2: **Setup:** The wizard and `ctxpipe doctor` also find Antigravity, Cline and GitHub Copilot Chat by their editor extension or app.

### Bug fixes

- fe580cb: **CLI:** For `ctxpipe auth login`, the CLI always prints the code, and the approval page approves only when the person presses Approve (GHSA-q84f-53jg-9ppm). Approve only a login that you started in your own terminal, after you compare the code.
- e999a7e: **CLI:** The `capture-lesson` skill that `ctxpipe memory init` writes no longer lets a new lesson remove a limit on what an agent may do without a person, and the `lessons-learned.md` seed writes each heading as the rule itself. Run `ctxpipe memory init` again to get the new text.
- 0bbcba6: **CLI:** `ctxpipe init`, `doctor` and `mcp add` no longer hang when an agent CLI does not answer `--version`. The probe stops after 5 s, and `doctor` names the agent that did not answer.
- f6e8126: **Memory:** A re-run of `memory init` moves a setup from a CLI version between 0.2.0 and 0.5.1 to the current layout, with the old lesson and decision records. A setup of CLI 0.2.0 repairs its hooks at the next agent session, so capture runs again. `memory doctor` reports an old setup and names the command that upgrades it.
- 788cac2: **Memory:** Capture works on OpenCode 2.x again.
- 788cac2: **Memory:** No memory hook starts a review of memory candidates at the start of a session, so text from an issue or a pull request in an unattended session cannot become a repository rule that way. `memory init` removes these hooks and the older copies of the memory pointer, which now is only in `AGENTS.md`.

## 0.5.2

### Patch Changes

- df99abc: The `ctxpipe doctor mcp` help text and next steps no longer name the removed `ctx_advisor` tool. They name `list_workspaces` instead.
- df99abc: `ctxpipe memory capture` now ignores the hook follow-up text of earlier captures. This stops the follow-up text from becoming new memory candidates.

## 0.5.1

### Patch Changes

- d8d5ca7: Local memory capture no longer raises candidates for subagent reports, which Claude Code sends to the main agent as prompts, or for pull request approvals: "approved" on its own no longer marks a decision. Each of these forced an extra agent turn to dismiss.

## 0.5.0

### Minor Changes

- 9ca0146: Get local memory into git and the graph. The Stop hook, `memory status` and `memory doctor` now report durable `.ai/memory` files left uncommitted, and the installed rule and skills tell agents to commit memory with the work it came from and to summarize that work in the pull request description. `memory init` now also installs the memory rule and skills for Claude Code (`.claude/rules/`, `.claude/skills/`), capture hooks for VS Code (`.github/hooks/ctxpipe-memory.json`) and a capture plugin for OpenCode (`.opencode/plugins/ctxpipe-memory.js`); a Claude Code hook that Cursor or VS Code also runs now stands aside when that tool has its own, so capture runs once. Ingestion reads `.ai/memory/lessons-learned.md` as an instruction source (below `AGENTS.md`), and extracts instruction files over 48,000 characters in chunks (split at headings, then paragraphs) instead of truncating them. Lessons already committed reach the graph the next time the file changes or the repository is re-indexed. `memory init` no longer replaces a team's `.ai/memory/README.md` because it mentions the current `memory-search` skill, and capture no longer proposes a glossary entry whenever a message mentions the glossary.

## 0.4.0

### Minor Changes

- 078c8e2: Graph ontology v2 (ADR-033). Predicates are grouped into relation families (`PART_OF`, `DECLARED_IN`, `TARGETS`, `REFERENCES`, `OWNS`, `SUPERSEDES`, `INFLUENCES`, change edges dated at merge); the overloaded `ABOUT` and the never-extracted `Concept` / `Capability` / `Topic` kinds are retired. Connector Markdown is parsed by deterministic extractors instead of the instruction LLM: Linear issues and teams (`Issue`, `Team OWNS Issue`, `Issue REFERENCES PullRequest`), Slack captures (`Thread REFERENCES PullRequest | Issue`), and the GitHub pull-request mirror (`PullRequest TARGETS Repository`, change edges, `PullRequest REFERENCES Issue`). Source repositories gain `Decision` nodes from ADR files and `Team OWNS Service | App | Library` from CODEOWNERS. One reference resolver joins URLs, identifiers and paths into shared keys. Evidence ids now follow `extractor:repositoryId:…:targetHash` so dedup, retraction and purge work for connector claims. Connector-only partial ingests skip the code extractors. New `GET /knowledge-graph/quality` (join density, orphans, evidence per claim). A healthy full ingest retracts leftover connector-derived instruction units; there is no second cleanup path. Instruction units are minted only from files whose purpose is to instruct (agent files, rules, skills, CONTRIBUTING, root and package READMEs, norm-named docs); other Markdown stays search-only. References to pull requests of connected repositories and to known-team Linear issues create stub nodes that the mirror later enriches; Linear issues derive their team from the identifier prefix when the mirror lacks it. Manual re-index (UI **Retry indexing**, `reindex-repositories` script) is now a full re-ingest: it ignores the last ingested commit and, after a healthy run, retracts evidence the repository no longer asserts, so re-indexing stops accumulating drifted LLM extractions; re-observed evidence is stamped with the run and the current commit. Re-ingest connected repositories after deploying.
- 9c9e889: Add API-key MCP auth as an OAuth alternative: `--auth api-key` writes a client-specific interpolation of `CTXPIPE_API_KEY` (never the secret) into repo or user MCP config. Mint organisation keys in Organisation settings; personal keys remain under User account. `doctor mcp` sends `x-api-key` when `CTXPIPE_API_KEY` is set in that process. Raise dashboard API-key rate limits so MCP is usable.

### Patch Changes

- 9c9e889: Write Cursor and Claude MCP config with `"type": "http"` so Cursor Agent CLI and Desktop accept the Streamable HTTP server.
- 2881db2: Fix first-run GitHub pull-request mirror setup so context-repository binding is transactionally visible and background initialisation uses explicit organisation scope. Prevent OpenWorkflow's stale parallel-branch control signal from falsely marking successful repository ingestions as failed.

## 0.3.4

### Patch Changes

- 19293bb: Support the generic tenant-bound MCP endpoint used by the ctx| Claude plugin.
- 21a2182: Emit a Claude Code–valid Stop continuation (`decision: block` + `reason`) and stop observing PostToolUse, which minted tool dumps as memory candidates.

## 0.3.3

### Patch Changes

- 9072089: Keep memory-capture follow-ups quiet: seed a one-sentence user reply, and stay silent when nothing was promoted.

## 0.3.2

### Patch Changes

- e6085e2: Stop Cursor memory capture from recapturing Stop `followup_message` as a new lesson, and stop classifying MCP/grep/test dumps from afterFileEdit and postToolUse. Cursor hooks observe user prompts only; tool-sourced pending ids are dismissed.

## 0.3.1

### Patch Changes

- 44dd8dc: Stop memory capture from looping on Cursor Stop follow-ups. Classify user/assistant speech only, raise the lesson bar, and emit a one-shot follow-up so promotion turns cannot recapture themselves.

## 0.3.0

### Minor Changes

- 52370f7: Require organisation membership for MCP and org-scoped REST. Harden Streamable HTTP transport and add ctxpipe doctor mcp plus version-pinned MCPJam diagnostic scripts.

## 0.2.0

### Minor Changes

- 492d964: Add local memory into CLI

## 0.1.1

### Patch Changes

- 7f148d1: Publish CLI to npm (retry after failed 0.1.0 release). Read CLI version from package.json instead of a hardcoded constant.
- 70855a0: .

## 0.1.0

### Minor Changes

- fb57f34: New CLI & device code auth flow
