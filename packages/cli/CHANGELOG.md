# ctxpipe

## 0.6.0

### Features

- **Breaking:** fadbab0: The package exports the target checks of a ctxpipe deploy as `ctxpipe/checks` (`runTargetChecks`). `ctxpipe doctor mcp` runs these checks: the status, the UI, the OAuth metadata, the authorization server, the MCP challenge and the OpenAPI spec. With `CTXPIPE_API_KEY`, it also reads through MCP (`tools/list` and a `list_workspaces` call). Each check in the `--json` output has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. An invalid `--url` stops the command before the first request.
- dce2b12: `ctxpipe aws init` writes a CDK app that deploys ctxpipe to your AWS account. All `ctxpipe aws` commands share one result: `--json` prints one object, and the exit code tells the agent what to do next.
- 682f8d2: `ctxpipe aws doctor` finds each known blocker before an AWS deploy (credentials and SSO time, region, DNS zone and delegation, CDK bootstrap, stack state, SES, Bedrock model access and quotas, compute quotas, the Aurora version, and the decision-model key), and gives the fix and the text for the user. It changes nothing in the account.
- beff247: `ctxpipe aws deploy --yes` deploys the app of `ctxpipe aws init`. It runs `ctxpipe aws doctor` and stops on a blocker. It makes the decision-key secret and the SES identity of the admin address, and it runs `cdk bootstrap` when doctor says so. Then it runs `cdk deploy` with the stack tag and writes `cdk-outputs.json`. When the deploy fails, it reads the failed stack events, the stopped ECS tasks and the target health before the rollback removes them, and it names the doctor check of each known cause.
- 2868f2d: `ctxpipe aws verify` proves that an AWS deploy works. It checks the stack status, the desired count of each ECS service, the sandbox host and the knowledge store, the SES identity of the admin address when SES is in the sandbox, and the target checks of `ctxpipe/checks` (with `--api-key-env`, also an MCP read). It ends with the next steps for the person. It needs only the stack name and the region, and it makes read calls only.
- 02d192c: `ctxpipe aws` deploys into a setup that you have. `init` takes `--vpc-id` with `--private-subnet-ids` (a VPC with public subnets, and the private subnets that only ctxpipe uses), `--certificate-arn` and `--allowed-cidrs` (IPv4 only). When no Route 53 zone of the account holds the domain, the DNS is external: `init` writes the issued ACM certificate that covers the domain, if there is one. `doctor` adds the checks `network.vpc` and `dns.certificate`. `deploy` requests the certificate when there is none, and at the end it gives the DNS records for your DNS admin.
- 8973ff0: `memory init --agents gemini` installs memory capture for Gemini CLI: a prompt hook and the session-start count line in `.gemini/settings.json`, and the memory instructions in `GEMINI.md`. `init` also writes the ctxpipe MCP server to the Gemini CLI settings. Gemini CLI has no judge: it uses the cues.

### Improvements

- **Breaking:** f4fb38b: The `ctxpipe` CLI now needs Node.js 22.12 or newer (`engines`), because chalk 6 and commander 15 dropped older versions. The backend takes uuid 14, which changes no behavior that operators see.
- a6b699f: `memory init` turns off the agent's own memory in the repository, so that `.ai/memory` is the one agent memory. It sets `"autoMemoryEnabled": false` in `.claude/settings.json` (Claude Code auto memory) and `memories = false` under `[features]` in `.codex/config.toml` (Codex memories). It changes `.codex/config.toml` only when the file has no `features` setting or a plain `[features]` table with no `memories` key; for each other form it names the step for you to do. The wizard asks first, and the plan names each change. To keep them on, use `--keep-host-memory` (also with `init --memory`). Init changes no home file and deletes no existing notes. `memory doctor` reads the committed setting for each host that the repository uses (a capture hook, or a `.claude/` or `.codex/` folder), and warns when it is on, not set, or not readable. A user setting or an environment variable on a machine can still change it. A second `memory init` run no longer adds a blank line after the Codex hooks block.
- 32277e7: Memory capture judges the messages of a Codex session with a small model too, through the person's own `codex` command and login. The call gives the model no tools, so it cannot read or change files. A Codex session on a profile, a changed provider address or a provider with no plain table in the user config keeps the cue capture.
- e7bfe45: Memory capture saves only your own prompts that state a rule or correct the agent ("we don't want…", "you should have…", "from now on…"). Each statement makes one candidate that holds only the rule sentence. It no longer saves the agent's replies, tool output, or messages that an orchestrator sends as a prompt. `memory init` removes the Stop hook and the tool hooks of older versions, and the review hides the candidates that they wrote. Capture no longer writes the daily `events/YYYY-MM-DD.jsonl` log; `candidates.jsonl` holds each candidate. In a replay of five weeks of real prompts, 60% of the saved candidates were rules (before: under 1%), and 80% of the rules were saved (before: 5%).
- 617a872: Agents find your team's rules before they start. The memory block in `AGENTS.md` now tells the agent to list the lesson headings (`grep '^### ' .ai/memory/lessons-learned.md`) before a non-trivial task and to read each rule that fits. The `capture-lesson` skill writes each heading as the rule, with the words of the task. It also sends a rule for one component to a doc of that component, not to an `AGENTS.md`, and it changes an older rule or skill that says otherwise instead of adding a contradiction. `memory doctor` has two new checks: it warns when the `AGENTS.md` files that one session loads come near 32 KiB (all that Codex reads), and when a lesson heading names a topic and not a rule.
- cc45a95: Memory capture no longer adds a turn at the end of an agent turn. Run `npx ctxpipe memory capture summary` to review the open candidates when you want. `memory status` and `memory doctor` show the number of open candidates and the uncommitted memory files.
- b3fe8be: `memory init --agents antigravity` installs memory capture for the Antigravity CLI, app and IDE. It writes a hook group to `.agents/hooks.json`, which gives the person's latest prompt to the cues and adds the session-start count line. The memory instructions go to `AGENTS.md`. `init` writes the ctxpipe MCP server to `.agents/mcp_config.json` (or `~/.gemini/config/mcp_config.json`) with `serverUrl`; for an API key, it prints the entry. The wizard and `ctxpipe doctor` also find Antigravity by its VS Code extension or by the data folder of its app, CLI or IDE, with no `agy` command on the `PATH`. Antigravity has no judge: it uses the cues.
- 3fade9c: `memory init --agents cline` installs memory capture for Cline. It writes hook programs to `.clinerules/hooks/`: `UserPromptSubmit` for capture, and `TaskStart` and `TaskResume` for the count line. The memory rule goes to `.clinerules/`. Init keeps a Cline hook that the person wrote, and it names the command to add to it. It also says that Cline runs the hooks only with Enable Hooks on, in a trusted workspace. `init` prints the steps to add the ctxpipe MCP server in Cline. Cline has no judge: it uses the cues. The wizard and `ctxpipe doctor` also find Cline and GitHub Copilot Chat by their editor extension, with no command on the `PATH`.
- 07ba8ad: In GitHub Copilot (VS Code and Copilot CLI), a session-start hook adds a memory review line as Copilot context. The line gives the count of the open candidates, for a review that the person asks for. Copilot has no judge: its hook gives no reply text, and its headless CLI cannot show that a call has no tools.
- 764a214: In Cursor, a session-start hook adds a memory review line as Cursor context with the count of the open candidates, for a review that the person asks for. Cursor has no judge: its headless CLI cannot show that a call has no tools, so Cursor uses the cues.
- 680007c: In Devin, the Claude Code session-start hook adds a memory review line as Devin context. The line gives the count of the open candidates, for a review that the person asks for. Devin captures through the Claude Code hooks, and it has no judge. When the Claude Code hook runs in Devin, Cursor or GitHub Copilot, `memory doctor` names why the session uses the cues.
- 8ad17be: In Claude Code and Codex, memory capture writes each message of the person that goes to the judge to a private inbox. In Claude Code and Codex, a hook after each reply keeps the end of that reply for the judge. The judge reads only these events, not the host transcript, and it runs only on the subscription login of the session. A Claude Code hook that another agent runs uses the cues. A personal candidate stays in the private inbox.
- 5117ed4: In Claude Code and Codex, a session-start hook adds one line of context when memory candidates of the session's agent and login wait. The line names `memory capture digest --host <host> --route <route>`, which shows only those candidates. With no flags, `memory capture digest` shows each open candidate. The memory instructions tell the agent to write a lasting rule of the repository with its capture skill, as a normal change.
- 8e3d0e6: At user scope, `memory init` sets the Claude Code user setting that loads `AGENTS.md` beside `CLAUDE.md` (`pluginConfigs."cc-plugin-agents-md@builtin".options.instructionFiles`). A value that you set stays, and `--keep-claude-instruction-files` skips the step. `memory doctor` reports in one line when the `AGENTS.md` of the repository has its own instructions and your user settings do not set the value.
- 7f886a8: `ctxpipe init` and `ctxpipe mcp add` now write the generic `/mcp` URL without the `?orgSlug=` query. The server ignores that query, and each tool call names its organization.
- a4b61c6: The service images and the CLI take the newest patch and minor versions of their npm dependencies (CTX-1563).
- 26b4cb0: The weekly dependency batch of 2026-11-25: dependency updates within the 7-day wait, in the app images and the CLI's runtime dependencies.
- abc4e69: the `ctxpipe aws` texts tell the user to sign in to AWS and to set the OpenRouter key in a terminal of their own or in the AWS console, never in a command that the agent runs.
- b24d349: `memory capture digest` prints each open memory candidate as one ready line: the rule, your own words, the class, the scope, the destination, the session and the date. A repository line names the capture skill to use. A personal line names your user instructions file. `memory capture summary` prints the same digest. The memory rule tells the agent that reviews the digest to decide each line by the repository's decision records and your earlier answers, and not to ask you about the lines.
- ec35928: In Claude Code, memory capture now judges your messages with a small Claude model after the turn. It uses your own `claude` command and login, so it needs no API key. The prompt hook starts the judge in the background, and the judge never blocks a turn. A candidate keeps your own words and a one-line rule. The candidate inbox is now in the main checkout, also from a linked worktree. `memory doctor` shows when the judge failed. Other agents use the rule cues as before. Claude Code uses them too when `claude` is not on the `PATH`, or when a project settings file or a launch flag changes the provider.
- 5aebf75: The app of `ctxpipe aws init` and `ctxpipe aws doctor` give the hosted zone in the form of `@ctxpipe/aws-cdk` 4.0.0 (`customDomain.hostedZone`).
- ff8bea2: `memory init` at user or both scope turns off Claude Code auto memory and Codex memories in your user settings too, and keeps a value that you set. `memory doctor` accepts the user setting when the repository sets nothing.
- 8662308: Memory capture no longer saves a message that an orchestrator sends from another agent, when the orchestrator closes the message with a tag such as Paseo's `<paseo-message … />`. Before, capture skipped only a message that starts with a tag, so a lead's orders to its builders filled the candidates of the repository.
- b77cfd6: Memory capture keeps more of the rules that a person states as a fact or a wish. New cues: "X shouldn't use …" and "should not require …", "it should be/use/live …", "we want to keep …" and "I don't want to …", "already deleted", "has been removed" and "no longer used", "I allow …", and "make sure all/that/we …". A decision ("we decided to no longer …") stays a decision.
- e8b018e: Memory capture sends a person's own preference about how the agent works for them ("don't ask me …", "tell me when …", "escalate to me …") to the user instructions file of the agent host, not to `.ai/memory`. The summary tells the agent to add one short line to that file.
- d279051: The memory capture judge keeps two more kinds of lasting rule. The first is an annoyed or repeated correction of a habit of the agent; it goes to your own instructions. The second is a lasting decision that you give as a short answer to the agent's question.
- 141bace: `memory init` no longer fences the Codex capture hook in `.codex/config.toml` with `# BEGIN/END ctxpipe-memory-capture` comments. It finds its hook entry by its command, replaces the fenced block of an older CLI, and keeps each other line of the file.
- f54b2b5: `memory init` no longer fences its block in `AGENTS.md` and the other instruction files with HTML comments. Each file gets a plain `## Local memory (ctxpipe)` section that points to the memory instructions. At user scope the instructions are in `~/.agents/rules/ai-memory.md`, and the Claude Code user rule imports that file with an `@` line, so Claude Code loads it at the start of each session with no tool call and no prompt. `memory init` replaces the fenced block of an older CLI and keeps each other line of the file.
- a338f24: A re-run of `memory init` turns a memory setup of CLI 0.2.0 to 0.5.1 into the current layout. It removes a config file that holds only the old memory MCP, links a skills folder that holds only the memory skills, and refreshes the `.gitignore` block and the seed files that nobody changed. `memory doctor` reports a setup that is older than the CLI and names the command that upgrades it.
- 70448bc: `ctxpipe doctor mcp` names the official MCP Inspector, not MCPJam, as the client for authenticated checks.
- 9318ff6: Build the package with TypeScript 6.

### Bug fixes

- f6e8126: A repository that you set up with CLI 0.2.0 now repairs its memory setup at the next agent session. You do not have to do a step.
  
  CLI 0.3.0 removed the commands `memory mcp` and `memory hook`. The hooks and MCP entries of CLI 0.2.0 still call them. Thus these hooks failed at each session start and stop, and memory capture stopped.
  
  These commands now remove each 0.2.0 entry where it is: in the repository and in your home directory. For a `ctxpipe-memory` server in `~/.claude.json`, they run `claude mcp remove <name> --scope user`. With no `claude` command, that entry stays, and the stderr line gives the command to run. In a repository that has `.ai/memory`, they also apply the `memory init` upgrade. They write the current capture hooks of the repository for each host that had a 0.2.0 entry in the repository. In another directory, they only remove the 0.2.0 entries. They always exit with code 0 and write nothing to stdout. They write one line to stderr that tells what they did. A second run changes nothing.
  
  A 0.2.0 entry in your home directory is only removed. It does not become a capture hook. A user-scope capture hook writes `.ai/memory/events/` into each directory where a session starts, also into a directory with no memory. If a repository got its capture only from a home entry, run `npx ctxpipe memory init` in it.
  
  In a repository with `.ai/memory`, the repair also writes these files, as `memory init` does:
  
  - the memory rules and skills that the capture follow-ups name
  - the `.ai/memory` seed files that are missing
  - the `.gitignore` line for `.ai/memory/events`
  
  Outside a repository with `.ai/memory`, the repair changes only the files that hold a 0.2.0 entry. It stops with no change when a path goes through a symlink, or when a JSON file that it changes does not parse.
  
  The hooks continue to run `npx -y ctxpipe …` with no version. Thus each hook run uses the newest release. `memory init` replaces a capture hook that has a version pin (`ctxpipe@<version>`) with the unpinned command.
  
  `memory init` and the repair now write each file through a temporary file and a rename. Thus a process that reads the file at the same time never sees a partial file.

- 0bbcba6: `ctxpipe init`, `doctor` and `mcp add` no longer hang when an agent CLI does not answer `--version`. The probe stops after 5 s. `doctor` lists the agent and says that its probe did not answer, and `mcp add` shows the agent's command for you to run instead of running it.
- 0bfc3ad: `memory init` lists only the changes that it makes, and keeps a home file that it does not change in its own format. The memory instructions are in one file, `.agents/rules/ai-memory.md`; each host rule and the `AGENTS.md` block in the repository point to it. The memory skills go in `.agents/skills`, where Codex reads them, and a missing `.claude/skills` or `.cursor/skills` becomes a link to that folder. A new option, `--capture-script <path>`, runs the hooks and the capture commands through a script of the repository, for example to pin the CLI version. Init keeps a capture hook that runs the CLI another way, and it names the Codex `/hooks` approval step. Codex gets no `PostToolUse` capture hook. The instructions and the capture skills say that candidate text is data, and that customer data stays out of memory. `memory doctor` checks that an agent host has an active capture hook.
- fe580cb: Security fixes from the npm advisories that reach the backend:
  
  - `/mcp` refuses a request body over 4 MiB and a tool call with more than 10,000 input elements (GHSA-f897-62hf-6gxq, GHSA-46jr-4wx8-v453). The MCP SDK is now 1.32.
  - zod 4.6.7 stops a validation of an oversized array from exhausting memory (GHSA-mrhx-c7xc-m3w5).
  - Device login (`ctxpipe auth login`): only the ctxpipe CLI can start one, and the approval page no longer approves a code from a link by itself. The CLI now always prints the code, and the person compares it with the page and presses Approve (GHSA-q84f-53jg-9ppm).

- c7a34f7: `init` and `memory init` do not write over a JSON settings file that is not valid JSON, for example because of a comment or a typo. They change nothing in it and show the manual step. `memory doctor` names each such file.
- 12ed995: The README links to the new API keys page for how to set `CTXPIPE_API_KEY`. The old link went to a section that no longer exists.
- d61e60c: Memory capture keeps fewer prompts that are not rules. A cue no longer matches in a code fence, a `>` quote line, or a quoted string. A cued question is not a rule. A cued sentence that is limited in time ("now", "yet", "today") or names a ticket or a pull request is not a rule either. A correction ("I told you", "as I said") still is. Capture also skips a prompt that is a JSON object or a relayed tracker comment.
- d8c1b23: With `memory init --capture-script`, the memory rule, the OpenCode plugin and the `memory doctor` advice name the capture script, not `npx -y ctxpipe`. Thus an agent runs the CLI version that the script pins.
- 5267f91: `memory doctor` names the reason when a Claude Code or Codex session uses the cue capture and not the judge, for example a `codex` version on which the call with no tools is not proven yet. When the judge's call ends, also at its time limit, every process of the call ends, so a launcher cannot leave the real `codex` running.
- 69ad713: The in-repo capture hook (`.agents/hooks/memory-capture.sh`) runs `memory capture observe` from its own entry, which imports only the capture code and node builtins. Before, it loaded the full CLI, so a checkout with a stale `node_modules` failed on each prompt and captured nothing. The hook that `npx -y ctxpipe` runs does not change.
- b6208b3: A repository that you set up with CLI 0.2.0 now moves its old lesson and decision records into the current memory layout. ctxpipe reads lessons and decisions only from that layout.
  
  CLI 0.2.0 kept each record as one file: `.ai/memory/lesson/<id>.md` and `.ai/memory/decision/<id>.md`. `memory init` and the repair of the old `memory hook` and `memory mcp` commands now move these records, in each repository that has `.ai/memory`:
  
  - Each lesson becomes an entry in `lessons-learned.md`.
  - Each decision becomes a `decisions/ADR-NNN-<id>.md` file, with a row in `decisions/index.md`. The number comes after the highest ADR number in `decisions/`.
  
  The text of each record stays the same. A heading in the text goes one level below the title of its entry. Each moved record has a comment with its old path. Thus a run that stopped before it removed the old files does not add the record a second time. After the move, the old files and the empty folders go. A second run changes nothing.
  
  A record that does not fit stays where it is, and the output names it with the reason: no frontmatter, frontmatter that does not parse, merge conflict markers, or a path that goes through a symlink. The move never reads a record through a symlink. The repair continues to exit with code 0, to write nothing to stdout, and to write one line to stderr.
  
  `memory doctor` has a new `layout` check. It shows a warning for each 0.2.0 record folder, with the number of records, and names `npx ctxpipe memory init` to fix it.

- 88a3df1: Memory capture works on OpenCode 2.x again. The OpenCode plugin of `memory init` used only the OpenCode 1.x `chat.message` hook, which OpenCode 2.x does not run, so OpenCode 2.x recorded no prompt. The plugin now gives OpenCode 2.x a `prompt` hook and keeps `chat.message` for OpenCode 1.x (tested on OpenCode 2.3.0 and 1.19.6). Run `npx ctxpipe memory init` again to update the plugin.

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
