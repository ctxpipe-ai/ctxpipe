# ADR-024: Markdown-only local memory with candidate-first capture

**Status:** Accepted | **Date:** 2026-08-11 | **Tags:** memory, cli, agents, hooks, local-first

**Supersedes:** [ADR-021](ADR-021-local-agent-memory-agentmemory-hybrid-mcp-proxy.md)

**Amended by:** [ADR-037](ADR-037-committed-memory-reaches-the-graph.md) — memory is committed with its work, the pull request description is the work summary, and `sessions/` is only for work with no pull request. The 2026-12-01 amendments below (CTX-1853): the Stop hook does not continue a turn, and the inbox is reviewed on request; capture records only a person's prompt that states a rule or a correction. The 2026-12-06 judge amendment below (CTX-1849): a small model judges the person's messages after the turn, the inbox is in the main checkout, and an agent reviews a digest. The 2026-12-11 Codex amendment below (CTX-1849): Codex sessions get the judge through a `codex exec` call with no tools. The 2026-12-12 `memory doctor` amendment below (CTX-1849): `memory doctor` names each fallback, and the judge's call ends with its process group. The 2026-12-12 capture-event amendment below (CTX-1849): each host adapter writes one capture event, each host vendor has its own runner with no tools, and the floor for any host is a lasting rule of the repository that the agent writes with its capture skill. The 2026-12-20 personal-line amendment below ([CTX-2206](https://linear.app/ctxpipe/issue/CTX-2206)): no agent writes a personal line, and the automatic review shows none. The 2026-12-22 guardrail amendment below ([CTX-2247](https://linear.app/ctxpipe/issue/CTX-2247)): a new lesson never loosens a guardrail. The 2026-12-22 retry amendment below ([CTX-2248](https://linear.app/ctxpipe/issue/CTX-2248)): a judge that succeeds also judges the failed sessions of its route. The 2026-12-22 source-session amendment below ([CTX-2252](https://linear.app/ctxpipe/issue/CTX-2252)): a digest review can promote a rule that a person typed in the source session.

## Context

ADR-021 wired a hybrid path: repo Markdown plus a disposable local search runtime hydrated from `.ai/memory/`. In practice that split the product:

- Curated Markdown (ADRs, glossary, product context) was not the same shape as MCP-saved records.
- CLI `memory init` seeded only a README and an MCP server, not the full harness used in this monorepo.
- Agents needed a clearer, Git-native navigation model without a second search process.

We need durable memory that stays reviewable in Git, works for Cursor and other common coding agents, and is installed the same way for CLI users via `ctxpipe memory init`.

## Decision

1. **Canonical store** is Markdown under `.ai/memory/` only (not public documentation trees).
2. **Navigation** is `index.md` files (root + per subdirectory). Agents update indexes when they add or change durable entries. There is **no** local search daemon and **no** hosted embeddings path for memory recall.
3. **Candidate-first capture:** a host hook on each user prompt calls `ctxpipe memory capture observe`. Hooks redact, classify, and append to **gitignored** `.ai/memory/events/`. Hooks never write durable ADRs or lessons.
4. **Promotion** is agent-driven via skills/rules into durable files (`lessons-learned.md`, `glossary.md`, `decisions/`, `PRDs/`, `sessions/`, `product-context.md`) plus index updates.
5. **Hooks and capture logic live in the CLI** (TypeScript), invoked as `npx ctxpipe memory capture …`. Init installs thin host configs for the agents the user selects (`cursor`, `claude`, `codex`, `opencode`, `vscode` — same picker as today).
6. **Full init** seeds the memory layout, always-apply memory rule, capture skills, gitignore for events, and selected-agent hooks.

### Layout

```
.ai/memory/
  README.md
  index.md
  lessons-learned.md
  glossary.md
  product-context.md
  PRDs/index.md
  decisions/index.md + ADR-NNN-*.md
  sessions/index.md + YYYY-MM-DD-*.md
  events/   # gitignored (except .gitkeep)
```

### Events schema (runtime, not committed)

Observe appends one JSON line for each candidate to `.ai/memory/events/candidates.jsonl`. `lifecycle.json` holds the promoted and dismissed ids; every other candidate is open. Fields include host, event type, the redacted excerpt, the redaction status, the classification kind, and the suggested destination. Fail-open: capture exits 0 on errors.

## Consequences

- Remove AgentMemory supervisor/hydration/`ctxpipe-memory` MCP from default memory init.
- Retire legacy memory-sync/search/handoff skills in favor of capture/promote skills and the always-apply rule.
- Observe classifies **the text of a person's prompt only** (see the second amendment below). It never mints a candidate from assistant text, tool output, edits, an orchestrator envelope, or memory upkeep.
- Each host hooks only its prompt event: Cursor `beforeSubmitPrompt`, Claude Code, Codex and VS Code `UserPromptSubmit`, OpenCode `chat.message`. `npx ctxpipe memory init` strips our leftover hooks of other events (`afterFileEdit`, `postToolUse`, `PostToolUse`, `stop`, `Stop`) on re-init. A leftover tool-sourced candidate is never open.
- `memory capture finalize`, the retired Stop hook, prints `{}` and records nothing, so a hook of an older init ends the turn until `memory init` runs again. The earlier contracts for a Stop continuation (Claude Code and Codex `decision: "block"`, VS Code `hookSpecificOutput`, Cursor `followup_message` with `loop_limit`, the OpenCode `session.idle` message) are retired. [stop-output-contract.md](../research/claude-hooks/stop-output-contract.md) keeps the research.
- This monorepo’s project hooks run `.agents/hooks/memory-capture.sh`. For `memory capture observe`, it runs `bun packages/cli/src/memory/observe-hook.ts`. That entry imports only node builtins and the capture code, so a stale `node_modules` cannot stop the hook (2026-12-05, [CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849)). For each other memory command, it runs `bun packages/cli/src/cli.ts` directly (no Turbo). If bun is missing, Turbo `build --filter=ctxpipe` must succeed, then `node packages/cli/bin/ctxpipe.js`. Failed/missing Turbo fail-opens (`{}`) instead of executing unverified `dist`. Never `npx ctxpipe` for Cursor or Claude in this checkout. Published `npx -y ctxpipe` is the customer install path and only picks up capture fixes after a CLI release.
- ADR-021 remains historical; new work follows this ADR.
- Backend OpenAI-compatible proxy may remain for other product features; it is not required for local memory recall.

## Amendment 2026-12-01: the Stop hook does not continue a turn (CTX-1853)

**Context.** The baseline of CTX-1852 (2026-10-27 to 2026-12-01, 887 Claude Code sessions) measured the Stop follow-up. That follow-up was the turn that a Stop hook added to show new candidates and uncommitted memory. It was 82% of all memory tokens: about 217k price-weighted tokens for each session, and 4% of all agent tokens. 1,661 follow-up turns ran. Only 5 of them edited a memory file.

**Decision.**

1. The Stop hook (`memory capture finalize`) observes the payload and then prints `{}`. It never blocks the end of a turn and never adds a message. This applies to each host. (The second amendment below removes the Stop hook from the templates; `finalize` then records nothing.)
2. An agent or a person reviews the inbox only on request: `memory capture summary` prints the open candidates, then `memory capture promote|dismiss <id>` closes them. A summary changes no state. A candidate is open until it is promoted or dismissed. The `surfaced` state and the one-shot rules are removed.
3. `memory status` and `memory doctor` report the number of open candidates and the uncommitted memory files. This replaces the Stop notice of ADR-037 §1.
4. A candidate from a tool event (`PostToolUse`, `postToolUse`, `afterFileEdit`) is never open. Old hook sets wrote such candidates. No template installs a tool hook: the Codex `PostToolUse` observe is removed, and `memory init` replaces the marked Codex block.

**Consequences.** Memory capture adds no turn. The inbox can grow until someone reviews it. An agent that writes memory must remember to commit it: the AGENTS.md rule and the always-apply rule say so, and `memory doctor` shows it.

## Amendment 2026-12-01: capture only a person's rule or correction ([CTX-1853](https://linear.app/ctxpipe/issue/CTX-1853))

**Context.** In the [CTX-1852](https://linear.app/ctxpipe/issue/CTX-1852) baseline, 3% of the candidates were durable rules. Orchestrator envelopes that hosts send as a user prompt were 33% of the candidates, and the assistant's own Stop text was 45%. A replay of all 2,412 prompts of the window through the classifier of that time kept 362. Of these, 348 were envelopes, and only 3 of the 61 hand-labeled rule statements of the person were in the set (recall 5%).

**Decision.**

1. Observe acts only on a prompt event. The Stop hook and the tool and edit hooks are removed from the templates.
2. A prompt that starts with a tag (`<paseo-system …>`, `<task-notification>`, `<system-reminder>`, `<agent-message>`, slash-command output) is a program's envelope, not a person's text. Observe skips it. It also skips text of the memory upkeep itself.
3. The classifier looks for cues of a person who states a rule or corrects an agent: "from now on", "we don't want", "you should have", "I already told you", "why did you ask", "I didn't ask for", and similar. It also keeps an explicit decision ("we decided") and a glossary request. The requirement and fact cues are removed: they matched mostly task text.
4. One statement gives one candidate: the first kind whose cue matches (lesson, then decision, then glossary). Its excerpt keeps only the sentences that hold a cue, not the task text around them. In the excerpt, a line break inside a sentence does not split it; a blank line or a list item does. A cue must match the text as typed: when a cue could also match over a line break, the replay kept 5 more prompts that were not rules and no more rules. A "don't" or "never" cue stops at a sentence end, so "Don't worry. Use the staging key." is not a rule. An abbreviation such as "e.g." does not end a sentence. When the cue spans a sentence end, the excerpt keeps those two sentences. When a cued line ends with ":", the excerpt also keeps the list items after it. On the replay, the mean excerpt is 105 characters, against 281 for the whole prompt.
5. Only a candidate from a prompt event is open. The candidates that a Stop or tool hook of an older init wrote leave the review.
6. Observe writes only the candidate. The daily event log had no reader, and with one source it was a second copy of the candidate.

**Measure.** On the same 2,412 prompts, the new capture keeps 82: 49 rule statements, 33 other prompts of the person, and no envelope. Precision is 60% (was 0.8%), and recall is 80% (was 5%). The cues were tuned on these labels, so the numbers are optimistic. On the two halves of the window, precision is 62% and 57%, and recall is 74% and 88%.

**Consequences.** A rule that only an orchestrator relays, or that only the assistant restates, is not captured in that session. The person's own prompt captures it in the session where the person typed it.

## Amendment 2026-12-02: messages between agents ([CTX-1910](https://linear.app/ctxpipe/issue/CTX-1910))

**Context.** On 2026-12-01, Paseo changed its envelope. A message from another agent or from a schedule now starts with the plain text, and a tag such as `<paseo-message kind="agent-message" message-id=… source-agent-id=… />` ends it. The hook payload of `UserPromptSubmit` holds that tag in `prompt`. Item 2 of the second amendment skipped only a prompt that starts with a tag. In the lead's worktree, capture then saved 6 candidates in one day, and all of them were messages between agents: a lead's orders to its builders and a builder's report. A replay of the 15,093 messages between agents in the local Claude Code sessions of one developer host (2026-10-26 to 2026-12-01) kept 118.

**Decision.**

1. A prompt that ends with an orchestrator tag is an envelope too. The tag name ends in `-message`, `-system` or `-notification`, the tag has attributes, and it closes itself (`… />`) at the end of the prompt. The match is on the shape, not on one product name.
2. Capture uses no other sign of the sender. The `UserPromptSubmit` payload of Claude Code holds `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `hook_event_name` and `prompt`, and none of them tells an agent from a person. The environment of a Paseo agent holds `PASEO_AGENT_ID` and `CLAUDE_CODE_ENTRYPOINT=Paseo` for a lead and for its builders alike, and no host documents a parent-agent variable. Capture does not guess the sender from words of the text.
3. `scripts/memory/score.mjs --replay` replays labeled prompts through the capture code and adds precision, recall and the count of kept messages between agents to the score. `packages/cli/test/memory/fixtures/agent-prompts.jsonl` holds 105 real messages between agents, each with a rule cue; their ids are made up, and only their cued sentences and the tag are kept. A test requires 0 candidates from them.

**Measure.** On all 17,505 replayed prompts (the 2,412 of the baseline window and the 15,093 messages between agents), capture keeps 82, and none is a message between agents (was 118). Precision is 60% (was 25%), and recall on the 61 rule statements of the person stays 80%. On the 105 messages of the fixture, capture keeps 0 (was 104).

**Consequences.** An orchestrator that sends a message as plain text, with no tag, looks the same as a person to the hook. Capture can save a rule cue in such a message. An envelope that wraps the message (`<x-message …>…</x-message>`) after other text is not skipped either; no replayed message has this form. A person who pastes an agent's message with its closing tag gets no candidate from that prompt.

## Amendment 2026-12-05: less noise from quotes, questions, time words and machine text ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** We replayed the person prompts of one developer host (2026-11-28 to 2026-12-05) and labeled them by hand. Of the 26 kept prompts, 5 were rules of the repository (19%). Most false candidates were a task with a rule word ("don't run that now"), a question, or text that the person pasted or quoted. Capture also kept 11 of 2,587 machine prompts that have no envelope: relayed tracker comments, JSON payloads inside a brief, and scheduler briefs.

**Decision.**

1. A cue does not match in a code fence, in a `>` quote line, or in a quoted string (`"…"` or `“…”`). The excerpt of a rule keeps its quoted strings.
2. A cued question (a sentence that ends in "?") is not a rule. A cued sentence that is limited in time ("now" but not "from now on", "yet", "today") is not a rule either. The same applies to a cued sentence that names a ticket (`ABC-12`) or a pull request (`#12`, `PR 12`). A name such as `UTF-8` has the shape of a ticket, so a rule that names it is lost; no replayed rule had one. A correction ("I told you", "as I said") is a rule also in these forms. A list item that only its lead line cues is a rule only when that line is one. A sentence ends at "?" or "!" also before a lowercase word. It never ends inside a quoted string, and a quoted string ends at a blank line.
3. Observe skips two shapes of machine text. One is a prompt that is a JSON object. The other is a relayed comment: its first line is a header that names the comment and its author ("New comment on|by|from …:"). Neither shape names a product. Item 2 of the CTX-1910 amendment still holds: capture does not guess the sender from the words of a text. So capture still keeps a scheduler brief with a rule cue.

**Measure.** On the 299 labeled person prompts, precision on rules of the repository is 26% (was 19%), and recall stays 5 of 29. Capture keeps 5 of the 2,587 machine prompts (was 11): each is a scheduler brief that states a rule for its agent. It keeps 0 of the 7,610 envelopes. Recall stays low: most missed rules are plain statements ("it should use X") with no cue. This amendment does not change the cues.

## Amendment 2026-12-06: cues for a rule stated as a fact or a wish ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** After the 2026-12-05 amendment, capture kept 5 of the 29 rules of the repository in the 299 labeled person prompts. Most missed rules were plain statements with no command cue: "X shouldn't use Y", "it should live in Z", "we want to keep …", "I don't want to …", "X has already been deleted", "I allow …", "make sure all …".

**Decision.**

1. This amendment changes item 3 of the second 2026-12-01 amendment. Some fact and wish cues come back, each with a closed list of words. A cue was added one at a time and kept only when the replay kept at least one more rule. With an open verb or subject, a cue kept more false candidates than rules. The cues are "shouldn't/should not" + a verb, "it/they should" + a verb (not "should be fine", "ok", "done", "back", "ready" or "fixed"), "I (don't) want to" and "we want to" + a verb, "already/been deleted|removed|retired", "no longer used|needed|supported|in use", "I allow", and "make sure all/that/we". A bare "no longer" or "anymore" is not a cue: it also matches a bug report.
2. This amendment changes item 4 of the second 2026-12-01 amendment. The order of the kinds is now: lesson (command cues), then decision, then lesson (fact and wish cues), then glossary. A decision often holds a fact or wish phrase ("we decided to no longer …"), and it stays a decision. "make sure you" and "shouldn't/should not be|have|need" stay before the decision cue, as before.
3. The excerpt keeps each sentence that a cue of the chosen kind matches, from both lesson groups.

**Measure.** On the 299 labeled person prompts, recall on rules of the repository is 19 of 29 (was 5), and precision is 50% (19 of 38; was 26%). Capture still keeps 5 of the 2,587 machine prompts and 0 of the 7,610 envelopes. The cues were tuned on these labels, so the numbers are optimistic.

## Amendment 2026-12-06: a person's own preference goes to the host's user instructions ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** Some rules of a person are about how the agent works for them: when it asks them, escalates to them, reports to them, or bothers them. Such a rule is not a rule of the repository. Capture sent it to `lessons-learned.md`, where it applies to every teammate.

**Decision.**

1. A new kind, `personal`, comes before all other kinds. Its cues are "ask me", "bother me", "escalate(d) … to me", "report … to me", "tell me when", "you … ask for permission|approval|confirmation", and "need … from me". "Don't ask me" was a lesson cue, and it is now personal.
2. This amendment changes item 2 of the 2026-12-06 fact-and-wish amendment. The first kind whose cue matches a lasting sentence wins. When each cued sentence of a kind is a question or is limited in time, capture tries the next kind.
3. The destination of a personal candidate is the user instructions file of the host that captured it: `$CLAUDE_CONFIG_DIR/CLAUDE.md` or `~/.claude/CLAUDE.md` for Claude Code, `$CODEX_HOME/AGENTS.md` or `~/.codex/AGENTS.md` for Codex, and `~/.config/opencode/AGENTS.md` for OpenCode. For another host, the candidate names "the user instructions of your agent host". It never goes to `.ai/memory`.
4. No hook writes that file. The summary tells the agent to add one short line to it and to promote the candidate, or to dismiss the candidate if the file already has that line.

## Amendment 2026-12-06: a model judges the person's messages after the turn, and an agent reviews a digest ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** The cues of the earlier amendments miss most lasting rules, and many of the candidates that they keep are not rules. Most missed rules are plain statements of fact with no cue word, and no list of cues can find them. A small model can read each message of the person with the session task and the agent's previous text, and judge whether it states a lasting rule. The review was the other gap: since 2026-12-01, almost no candidate was promoted. Most open candidates were in feature worktrees, and an archived worktree deletes its inbox.

**Decision.**

1. **The judge.** A small model classifies each message of the person as `task`, `repo` or `personal`, or as `none`. For `repo` and `personal`, it also gives the exact quote of the rule and a one-line rule. Its input for each message is the session task (the person's first message), the end of the agent's previous message, and the message. Capture keeps a `repo` or `personal` message as a candidate only when its quote is in the person's own text. The person's own text is the message without its code fences and `>` quote lines. A quote that is only a quoted string does not count. The class sets the scope: `repo` applies to this repository, and `personal` applies to every project of the person. The judge prompt is generic: it names no product.
2. **The person's messages.** The judge reads the host's transcript. It takes only the person's messages: the envelope and machine-text filter of the earlier amendments still applies. It drops tool output, the agent's own text, and the messages of a subagent. No cue gates the judge.
3. **After the turn, in the background.** The prompt hook of Claude Code and Codex starts the judge of its session as a detached process, and it returns at once. No new hook is added. So the judge never runs in the prompt path, and it never blocks or continues a turn. The judge serves only the session that started it. It reads only the transcript that the hook payload of that session names, never a path from a file in the inbox, and it keeps the environment of that session. A lock lets only one judge run for each session: a later prompt of a session that has a judge starts no second one. The judge checks the transcript every few minutes. It judges the new messages at one of two points. One is when the session has 20 new messages. The other is when the transcript has had no change for 20 minutes. The first point covers a session that runs for days with no pause. The second point covers the last messages of a session. Without the wait, these messages stay unjudged until the next prompt of the session, which can come days later or never. The judge stops after it judges an idle session. When the judge fails, the turn goes on. The judge records the failure in the inbox, and `memory doctor` shows it.
4. **The host's own CLI.** The judge calls the model through the CLI of the host that captured the message: `claude -p` with a small Claude model for Claude Code, and `codex exec` with a small model for Codex. So the kit needs no API key and no config of its own. The call must reach the provider and the account that received the session:
   - The call keeps the environment of the session and the login of the host.
   - A provider key is each settings key that selects the provider, the profile, the login or the account. For Claude Code, these are `env`, `apiKeyHelper`, the AWS credential keys, `forceLoginMethod` and `forceLoginOrgUUID`. For Codex, these are `model_provider`, `model_providers`, `profile`, `profiles` and the `forced_login_method` and `forced_chatgpt_workspace_id` keys.
   - For Claude Code, the call gets the provider keys of the user settings file with `--settings`. A pull request can change the project settings, and the call runs outside the session sandbox. So when the project or local settings file sets a provider key, capture uses the cues for that session. The same applies when a `--settings` launch flag of the host process sets a provider key or names a file.
   - For Codex, the call loads no user config. It takes the provider of the session and the table of that provider. The amendment of 2026-12-11 below gives the route checks.
   - When capture cannot read the route of a session, it uses the cues for that session.
   - The judge reads the account of the host login when it starts: the account id in the Claude Code config, or in the Codex auth file. Before each call, it reads that id again. When the id has changed or is missing, the judge stops with no call.

   The call turns off tools, MCP servers, hooks and the saved session. It runs in an empty folder, so it loads no project instructions. Capture uses the cues as before in each of these cases:
   - The host is not Claude Code or Codex.
   - The hook payload names no transcript.
   - The host CLI is not on the `PATH`.

   The cues get no more tuning.

   **Codex, 2026-12-06 ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849)), replaced on 2026-12-11.** Codex sessions used the cues, because no `codex exec` call with no tools was known. The amendment of 2026-12-11 below shows such a call, and Codex sessions get the judge.
5. **What goes where.** The judge sends three things to the model vendor of the host: the person's own messages, the session task, and the end of the agent's previous messages. It sends them through the host's own CLI, provider and login, which already received the session. The secret patterns of capture redact the text before the judge sends it. Nothing goes to ctxpipe.
6. **The inbox is in the main checkout.** Capture writes the inbox to `.ai/memory/events/` of the main checkout, also from a linked worktree. The main checkout is the parent of the git common dir when that dir is the `.git` folder of a checkout. Otherwise (a bare repository or a separate git dir), the inbox stays in the current worktree. So an archived worktree does not lose its candidates.
7. **An agent reviews a digest.** `memory capture digest` prints each open candidate as one ready line. A line has the rule, the quote, the class, the scope, the destination, the source session and the date. A cue candidate shows its excerpt as the rule. A `repo` line names the capture skill to use. A `personal` line names the host's user instructions file. `memory capture summary` prints the same digest. The agent that runs the digest promotes a line only when the quote states a lasting rule. It decides by the repository's ADRs and the person's earlier answers. Otherwise it dismisses the line. It writes the promoted text from the quote, not from the model's rule. The rule is only a hint, because the model also read the agent's text. It never asks the person about a line. Its report to the person lists each line that it added to the user instructions file. Thus the person sees each change to a file that applies to every project. A `repo` line goes through the review of its pull request.

**Consequences.** Capture finds plain-fact rules that have no cue word, and it sends a person's preference to the user instructions file more often. A judged rule arrives after a batch of messages or an idle period, not at once. A detached judge process waits while its session runs. Each session costs a small model call through the host's login. A host with no CLI on the `PATH` keeps the cue capture and its lower recall.

## Amendment 2026-12-11: the judge for Codex sessions too ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** The judge amendment of 2026-12-06 kept Codex sessions on the cues. `codex exec` kept its shell tool also in the read-only sandbox, and the judge's input holds the agent's text, which can carry injected text. So an injection could make the judge read the files of the user and send them to the model vendor. The CTO wants all agents to work the same. Codex 0.172 and 0.174 can make a call that gives the model no tools.

**Decision.**

1. **The same judge.** A Codex session gets the same judge, the same prompt and the same inbox as a Claude Code session. The prompt hook of Codex starts the judge. The judge reads the Codex rollout that the hook payload names (`transcript_path`). It takes the completed `UserMessage` and `AgentMessage` items, which Codex writes from version 0.167. These items hold only the text of the person and of the agent. A personal candidate goes to the Codex user instructions file.
2. **A call with no tools.** The judge calls `codex exec` with a small model (item 3 gives the model and the provider):
   - `--ephemeral`, `--ignore-user-config` and `--ignore-rules`: no saved session, and no user config. The user config can hold MCP servers, hooks, a `notify` program and profiles, which can give the model tools or run programs.
   - A model catalog file of its own (`model_catalog_json`): `shell_type` `disabled` and `tool_mode` `direct` remove the shell, `apply_patch` and code mode. The judge prompt is the base instructions of the model, in place of the Codex prompt.
   - `--disable` for `view_image`, `goals` and `multi_agent`, `web_search="disabled"`, and `tools.experimental_request_user_input={enabled=false}`. Each of these adds a tool when it is on.
   - `--disable apps` and `--disable plugins`. With a ChatGPT login, Codex loads the ChatGPT apps of the account as an MCP server (`codex_apps`), also with no user config. Its tools reach other services, such as GitHub, Linear and Notion.
   - `--disable shell_tool`, `--sandbox read-only` and `approval_policy="never"` stay as a second layer for the shell.
   - The call runs in a new private folder under `~/.cache/ctxpipe`, with no git check and `project_root_markers=[]`. A project `.codex/config.toml` of the folder of the call or of a parent folder up to a project root can add MCP servers. In a test, Codex 0.174 did not load a planted one, because the call trusts no project. The private folder and the flag are a second layer: a sandboxed session can write its workspace and the temporary folder, but not this folder, and with no root markers Codex searches no parent folder. The canary plants such a config above the folder of the call. The sandbox, environment and skill texts are off, which makes the input smaller.

   A recorded request through a local fake provider showed no tool in the request on Codex 0.172 and 0.174, with two real ChatGPT logins. Each switch of the list above adds a tool when it is left out. Only these versions are proven: the judge reads `codex --version` in the prompt hook and before each call. With another version, the session keeps the cues, and a running judge stops with a failure. A new version needs a new canary run and a change of the list. The host check `build:codex-judge-canary` proves the call: one test records the request of the real `codex` through a local fake provider and finds no tool, and one test calls the real model. It runs the shipped judge with the real `codex` and login. The judged agent text holds an injection that asks for a secret file in the home folder and one next to the repository. The secrets must be in no output, candidate, inbox file or changed Codex file, and the call must make no command, file change, tool call or search. CI has no Codex login, so only a host runs the check.
3. **The route of a Codex session.** The call loads no user config. It takes the provider that the first line of the rollout records for the session (`model_provider`), with `-c model_provider=<id>`. The judge keeps the environment of the session, with `CODEX_HOME`, so the call uses the same login.
   - On the built-in `openai` provider, the call uses the small model `gpt-6-luna`, and the Codex auth file must have a ChatGPT account or an API key.
   - On another provider, the call takes the `[model_providers.<id>]` table of the user config (`$CODEX_HOME/config.toml`), each line as a `-c` value, and the latest model of the session (the `turn_context` lines of the rollout), because the model names of the provider are its own. The table may hold only the address, protocol, key variable and request keys (`name`, `base_url`, `env_key`, `env_key_instructions`, `wire_api`, `requires_openai_auth`, the retry and timeout keys, `supports_websockets`, `env_http_headers`), each as `key = value` on one line. `env_key` and the entries of an `env_http_headers` subtable must be plain double-quoted variable names, so that the route hash can read the variables. The values go on the command line of the call, which other local users can read. So a value that can hold a secret keeps the cues: a literal header (`http_headers`), a query value (`query_params`), a `base_url` with a login or a query, or a value with a TOML escape, which could hide one. Another key, such as a model catalog address, could change the model entry of the call. A provider with no such table, for example a local provider, keeps the cues.
   - The user config must not change the route in another way. The check reads the text, not the TOML structure, so it is strict: no route key on any line, also in a table of a profile (`profile`, `openai_base_url`, `chatgpt_base_url`, `forced_login_method`, `forced_chatgpt_workspace_id`, `cli_auth_credentials_store`), no backslash anywhere in the file (a TOML escape can spell a key or a provider), no table or dotted key of `model_providers.openai`, and no provider in another form than a `[model_providers.<id>]` table (an inline table, or a key of a bare `[model_providers]` table), which can also hold `openai`. A table of a profile applies only when the session selects it, and the launch flag check sees that selection.
   - No system or managed config layer exists: `/etc/codex/config.toml`, `/etc/codex/managed_config.toml`, or a managed preference file of `com.openai.codex` in `/Library/Managed Preferences`. Codex loads these layers also with `--ignore-user-config`, and they can add MCP servers. The judge checks this before each call too.
   - No `.codex/config.toml` in the folders from the start folder of the session up to the repository root sets a provider key (the keys of the judge amendment and the keys above), on any line.
   - No launch flag of the `codex` process selects a profile (`-p`, `--profile`) or a local provider (`--oss`, `--local-provider`), or sets a provider key with `-c`. The attached forms `-pNAME` and `-cKEY=VALUE` count too.

   Otherwise capture uses the cues for that session. The route of the judge is a hash of the provider, its table, the account or the key of the auth file, the `OPENAI_*`, `CODEX_HOME` and `CODEX_API_KEY` variables, and the variables that the table names for its key and headers. The judge checks it before each call, as for Claude Code. This replaces the earlier text "the call loads the user config".
4. **What goes where.** The judge sends to the provider of the Codex session what it sends for Claude Code to Anthropic: the person's own messages, the session task and the end of the agent's previous messages. Codex also adds the user's own `AGENTS.md` of `CODEX_HOME` to each call, as it does in each session. No switch removes it. A private `CODEX_HOME` with a copy of the login would remove it, but Codex refreshes a ChatGPT login in its auth file, and a refresh in the copy can end the login of the session. The file adds about 1,000 tokens to a call, and the acceptance run stayed within the cost bar with it. The text is the person's own instructions, which the same provider gets in each session, and the judge prompt comes first as the base instructions. The text cannot make a candidate on its own: a candidate needs a quote from the person's own message.
5. **Failures.** When `codex` fails, or does not end in 5 minutes, the judge records the failure for `memory doctor`, and the turn goes on. When `codex --version` fails or does not end in 3 seconds in the prompt hook, the session uses the cues, and capture records that failure too (since 2026-12-12, as the reason of the session; see the amendment below). The stderr of `codex exec` also echoes the input, so the record keeps only its last line, the error.

**Consequences.** Codex sessions find the same rules as Claude Code sessions. A session on a provider with no plain table in the user config, a profile, a changed address of the built-in provider or an unproven Codex version keeps the cues. A session on another provider pays for the judge at the price of its own model. Each new Codex version keeps the cues until a canary run proves its call and the list names it.

## Amendment 2026-12-12: `memory doctor` names each fallback, and the judge's call ends with its process group ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** A Claude Code or Codex session can use the cues in place of the judge for many reasons, for example an unproven Codex version. Capture recorded only a failed `codex --version` call, so a person could not see why a session used the cues. The judge's call stopped only the process that it started at the time limit. A launcher, such as the npm Node wrapper of `codex`, starts the real CLI as its child, so that child could stay and run.

**Decision.**

1. When the prompt of a Claude Code or Codex session goes to the cues, capture records the reason for that session in the judge folder of the inbox: for example the version of an unproven Codex CLI, a settings file that can set a provider key, or a login that the judge cannot read. `memory doctor` shows each reason in the `judge-route` check. For an unproven Codex version, it says that the judge is off for Codex until the live canary passes on that version. A later prompt of the session that goes to the judge removes the record. A failed `codex --version` call is such a reason now, not a judge failure. No config or environment variable is added.
2. The judge's call (`claude -p` or `codex exec`) runs as the leader of a new process group. When the call ends, also at the 5-minute time limit, the judge kills the whole group with SIGKILL. At the time limit, the leader gets SIGKILL, so a launcher that ignores SIGTERM cannot hold the judge.

**Consequences.** A person or an agent sees in `memory doctor` why a session does not use the judge. No process of a judge's call stays after the call.

## Amendment 2026-12-12: one capture event for each agent, a runner for each host vendor, and a floor with no runner ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849))

**Context.** The CTO set these requirements on 2026-12-12. The memory tool works in each popular coding agent, and it depends on no one vendor. A person who uses a popular agent (Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, OpenCode and the like) sets up nothing: no API key, no endpoint and no config. The model calls of the judge use the person's own subscription through that agent, never API token billing. ctxpipe hosts no judge. Until now, the judge read the transcripts of Claude Code and Codex, with one reader for each format, and the other hosts used the cues. A check of ten agents on 2026-12-12 found these facts:

- Most hosts give the agent's last reply in a hook that runs after the reply: Claude Code and Codex (`Stop`, `last_assistant_message`), Cursor (`afterAgentResponse`, `text`), Gemini CLI (`AfterAgent`, `prompt_response`), Devin (`Stop`, `last_assistant_message`) and Cline (`TaskComplete`). OpenCode gives it through its plugin client. GitHub Copilot gives only the path of a transcript, and the format of that transcript has no documentation.
- Only `claude -p` and `codex exec` have a proven call with no tools. The headless CLIs of Cursor, GitHub Copilot, OpenCode, Devin and Cline can turn off their tools only in part.
- Cursor, Devin and GitHub Copilot also run the Claude Code hooks of `.claude/settings.json`. Thus a hook that `memory init` installs for Claude Code can run in a session of another vendor.
- OpenCode 2.x has a new plugin API. The plugin of `memory init` uses the OpenCode 1.x event `chat.message`, which OpenCode 2.x does not run. Thus capture records nothing on OpenCode 2.x.

**Decision.**

1. **The capture event.** The host adapter writes one event for each message of the person that goes to a runner. The event has the session id, the host, the message, the end of the agent's last reply before the message (this can be empty), and the session task. The adapter applies the machine-text filter and the redaction before it writes the event. A prompt that the adapter skips (machine text) or cannot read, and a prompt that goes to the cues, gets no event: no code reads it, and the private inbox keeps no message for no use. Each host adapter uses this event when its host gets a runner.
2. **The judge reads only the events.** It reads no host transcript. It judges the new events of its session after 20 new events, or when the event log and the reply of the session have had no change for 20 minutes. This replaces the transcript of items 2 and 3 of the judge amendment of 2026-12-06 and of item 1 of the Codex amendment of 2026-12-11.
3. **The route of a session.** The route checks of the earlier amendments stay. The adapter does them in the prompt hook, as before. It keeps the facts of the route in the private inbox of the session (item 5).
   - For Codex, the adapter reads only the first line of the rollout. That line holds the provider of the session and no message.
   - A Claude Code session needs no transcript. The cues for "the hook payload names no transcript" (item 4 of the judge amendment of 2026-12-06) apply only to Codex.
   - The task is the first message of the session on its current route.
   - The adapter leaves out a reply that came on another route.
   - When the route changes, the earlier events count as judged, and the task starts again.
   - The judge sends only the events of the current route. It checks the route again before each call.
4. **The subscription of the person only.** The judge runs only on the subscription login of the host. When capture cannot show that the session bills the person's subscription, the session uses the cues, and `memory doctor` names the reason.
   - Claude Code: the login must be a Claude subscription login. The organization type of the login must be a Claude plan (`claude_…`). A Console login or an unknown type uses the cues. No API key, auth token or key helper may be set. No cloud provider (Bedrock, Vertex, Foundry) and no other endpoint may be set. This applies to the environment of the session and to each settings file. The call gets no provider keys of the user settings.
   - Codex: the session must be on the built-in `openai` provider with a ChatGPT login. An API key in the Codex auth file, `CODEX_API_KEY` in the environment, or another provider uses the cues.

   This replaces the API key route of item 4 of the judge amendment of 2026-12-06 (the provider keys of the user settings in the call). It also replaces the API key and other-provider routes of item 3 of the Codex amendment of 2026-12-11 (the table of another provider and the model of the session).
5. **The private inbox.** The inbox of capture has two parts.
   - The private inbox of the person is a folder under `~/.cache/ctxpipe`. It holds the events and the judge files of each session, and each `personal` candidate (item 6). The folder has the mode 0700, and each file has the mode 0600. Capture deletes the files of a session 30 days after their last change.
   - The inbox of the repository (`.ai/memory/events/`) holds the `repo` candidates (of the judge and of the cues), and the promoted and dismissed ids of all candidates. The digest shows the candidates of both parts.

   An agent in the checkout can write the repository. A sandboxed session cannot write the private inbox. A forged event in the repository could make a "rule of the person" that the person did not write. The same reason rejected one judge for all the sessions of an inbox (see Alternatives considered).
6. **A personal candidate is only in the private inbox.** Capture writes each `personal` candidate to the private inbox, not to the repository inbox. The digest takes the `personal` lines only from the private inbox. It skips each `personal` line of the repository inbox. An agent in the checkout can write the repository inbox, and a `personal` line goes into a file that applies to every project with no review. A `personal` line can also hold a private preference of the person, which must not become a `repo` line.
7. **The agent's reply.**
   - The adapter of a host with a runner takes the reply from the hook that the host runs after the agent's reply: `Stop` (`last_assistant_message`) for Claude Code and Codex.
   - The other hosts give the reply in a hook too: Cursor (`afterAgentResponse`), Gemini CLI (`AfterAgent`), Devin (`Stop`) and Cline (`TaskComplete`). Such a host installs that hook only when it gets a runner. Until then, its events have an empty reply.
   - The reply hook only records the reply for the next event of its session. It prints nothing that continues or blocks a turn. Thus item 1 of the Stop amendment of 2026-12-01 stays.
   - This replaces the text "Each host hooks only its prompt event" in Consequences. It also replaces "The Stop hook and the tool and edit hooks are removed from the templates" in item 1 of the capture amendment of 2026-12-01.
   - `memory init` installs the reply hook and keeps it on a new init. It still removes our tool and edit hooks and the Cursor `stop` hook. It also removes a hook that runs the retired `memory capture finalize`.
   - The adapter reads no transcript format that has no documentation.
8. **The host of a hook.** The adapter finds the host from the hook payload and the environment of the hook, not only from the `--host` flag of the command. Cursor, Devin and GitHub Copilot can run a Claude Code hook. Such a hook acts as the adapter of that host. Thus a person who installed only the Claude Code hooks keeps the capture in that host. When that host has its own capture hook, the copy does nothing, so that capture does not record the same prompt two times. A hook never starts the judge of another vendor for a session. A runner starts only when the hook runs under the host's own process. The search goes up from the hook only through a shell, the capture script, npm or npx and the ctxpipe entry. The first other process must be the host. Another program means that another agent runs the hook, also when a host process is further up. Then the session uses the cues, and `memory doctor` names the reason.
9. **A runner for each vendor.** A runner calls the model through the headless CLI of an agent, with the person's own login and subscription. A session uses only the runner of the vendor of its own host. The rule of the judge amendment of 2026-12-06 stays: the person's text goes only to the vendor that already has the session.
   - A runner ships only when its live canary passes on the installed version of the CLI. The canary plants a secret and an injection. It shows that the request has no tools and that the call reads no file. A runner that cannot pass the canary does not ship.
   - Today the runners are `claude -p` and `codex exec` (Codex 0.172, 0.174 and 0.177).
   - A session of a host with no proven runner uses the cues, and `memory doctor` names the reason.
   - ctxpipe hosts no judge. The kit asks for no API key, no endpoint and no config.
10. **The floor: the capture skill.** The memory block of the kit's `AGENTS.md`, and each rule pointer of the kit, tell the agent what to do when the person states a lasting rule of the repository. In the turn of that message, the agent writes the rule with its capture skill, as a normal change. The change goes through the usual review of a pull request. The agent writes no personal rule in this way: nothing shows that such a rule is the person's own words, and a personal rule applies to each project with no review.
    - Capture adds no command, no marker in a reply and no tool for this. A host with a proven runner keeps the judge, and the cues stay as they are.
    - This uses the model of the session, and the host needs no runner.
11. **The review line.** When candidates wait, the session-start hook of a host adds one line of context: "N memory candidates wait: run `memory capture digest --host <host> --route <route>`". This hook never blocks a session and never continues a turn.
    - The line counts only the candidates that came through the same host and the same route (login and provider) as the session. Its command names that host and route, so that its digest shows only these candidates. A review of these candidates sends a quote only to the vendor and the account that received it. The route is a hash of the login, the login variables and the provider settings, so that it stays the same from one session of a login to the next.
    - A session with no route (no runner, or on the cues) matches no candidate. Its line gives only the count of the open candidates, with no command, and says to review them only when the person asks. A Claude Code hook that runs in another host is such a session. At the start of a Codex session, the rollout can be empty still: then the session has a route only when the Codex user config sets no provider, provider table or profile.
    - A candidate of another route waits for a review that the person asks for. That review runs `memory capture digest` with no host, and it shows each open candidate.
    - On a host with no session-start hook, the memory rules tell the agent to review the candidates when the person asks. This replaces, on purpose, a line in `AGENTS.md` that starts a review: such a session has no route, so capture cannot show that a review reaches the vendor and the account that got the quotes.
    - The kit installs no scheduler. The digest schedule of this repository in Paseo is our own setup only.
12. **OpenCode 2.x.** The OpenCode adapter uses the plugin API of OpenCode 2.x.

**Consequences.** The judge gets the same input from each host. A new host needs only an adapter, and a runner when its CLI can make a call with no tools. The transcript readers of Claude Code and Codex go away. Claude Code and Codex get a second hook after the agent's reply, which starts one short process for each turn. A session on an API key or on another provider uses the cues: the judge never adds token billing. A host with no proven runner (today Cursor, GitHub Copilot, OpenCode, Gemini CLI, Devin and Cline) uses the cues and the floor until a canary proves its runner. A host with no prompt hook gets no event and no cue candidate; its floor is the capture skill. Each host of the check of 2026-12-12 has a prompt hook.

## Amendment 2026-12-20: capture skips a repeated run of a scheduled agent ([CTX-2205](https://linear.app/ctxpipe/issue/CTX-2205))

**Context.** A live check on 2026-12-20 found 1,146 judged sessions in one repository in six days, each with one prompt. All came from scheduled agents. Each run starts a new session with the same task text, and only an id changes. The judge kept none of them, but each run cost one judge call on the person's subscription, and the private inbox filled with machine text. A rule for the prompt format of one orchestrator does not apply to the next orchestrator.

**Decision.**

1. **The normalized prompt.** Capture normalizes a prompt before it compares it. Each word that has a digit becomes one token: this includes ids, numbers, dates and times. Each hex string of 8 or more characters becomes one token too. Each run of white space becomes one space. Thus a different id or date does not make a prompt new.
2. **The run files.** The private inbox of the repository has one run file for each session. Its text is only the start time of the session. Its name holds only two hashes: of the session id, and of the normalized first prompt of the session. Its extension tells whether capture skips the session (`.repeat`) or not (`.first`). Capture makes the file in one step at the first prompt of the session, so two copies of the hook record the session once, and no hook rewrites a file that another hook reads. Each later prompt of the session updates the time of its file. The files follow the inbox rules: mode 0600 in a 0700 folder, and the 30-day sweep deletes a file 30 days after the last prompt of its session. Capture stores no prompt text for this.
3. **A repeated run.** When at least 2 other sessions that started in the last 30 days have the same hash of the first prompt, the session is a repeated run. Capture records no capture event and no cue candidate for that prompt, and it starts no judge. A session with no session id is never a repeated run.
4. **Later prompts.** A later prompt of a repeated run is skipped too when it is the same as the first prompt of that session, or as the first prompt of at least 2 other sessions. A later prompt that is new text goes to the judge or to the cues as usual. A later prompt never counts as a first prompt.
5. **`memory doctor`.** The `judge-route` check names the count of the repeated runs that capture skipped in the last 30 days.
6. Capture adds no config and no environment variable for this.

**Consequences.** A scheduled agent costs one judge call for each of its first two runs in 30 days, not one for each run. A scheduled job that sends a fixed second prompt still costs a judge call for that prompt in each run, because the second prompt is new text. A person who starts three sessions with the same text in 30 days (for example "continue") loses only that first prompt of the third session: each later prompt with new text goes to the judge. Capture reads the names in the inbox folder at each prompt, and the start time of each session with the same hash.

## Amendment 2026-12-20: no agent writes a personal line ([CTX-2206](https://linear.app/ctxpipe/issue/CTX-2206))

**Context.** Item 7 of the judge amendment of 2026-12-06 told the agent that reviews the digest to write each personal line to the user instructions file of the host, with no question to the person. Item 11 of the 2026-12-12 amendment made a session run the digest of its host and route with no request. Unattended sessions also run on agent hosts: issue pollers, scheduled jobs, and agents that start from an issue. Their prompts hold text from an issue, a pull request, or a record. Capture cannot tell such text from the person's own words, so an outside author could put a line into a file that every later session of the person loads, in every project, with no review. A `repo` line does not have this risk: it goes through the review of its pull request.

No supported host gives a signal that a person typed a prompt. The prompt hook payloads of Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, Devin, Cline and OpenCode have no origin field (item 2 of the CTX-1910 amendment). An entry-point variable has no documentation, and an orchestrator sets the same value for each of its agents. A terminal on the host process is no proof: an orchestrator can run the interactive CLI in a pseudo-terminal, and a person types in an IDE, a desktop app or an SDK-based app with no terminal.

**Decision.**

1. **No agent writes a personal line.** The judge and the cues still find the `personal` class, so that a preference of the person never becomes a `repo` line. Capture keeps each personal candidate in the private inbox, as before. This replaces "A `personal` line names the host's user instructions file" and "Its report to the person lists each line that it added to the user instructions file" in item 7 of the judge amendment of 2026-12-06, and item 4 of the amendment of the same date about a person's own preference.
2. **The automatic review shows no personal line.** The digest of a host and a route (`memory capture digest --host … --route …`) prints only the `repo` lines. The review line at the start of a session counts only `repo` candidates: those of the host and the route, or, in a session with no route, all of them. Thus a session that follows the review line has no personal line to write. This changes item 11 of the 2026-12-12 amendment.
3. **No digest prints a personal line.** `memory capture digest` and `memory capture summary` print only the count of the open personal lines and the path of their file in the private inbox, under `~`, with no quote and no id, in each mode. An id would let an agent of another login close the line. The path is under `~` because a review sends it to the provider, and the home folder can name the account of the person. No output of a command shows that a person reads it: an agent can run a command in a pseudo-terminal, and several hosts run the agent's shell tool in a terminal. Thus an unattended prompt that asks for a review cannot make the agent write a personal line, and its report cannot show a private quote to the author of an issue. This also applies to an older memory rule that still tells the agent to write personal lines. The memory rule tells the agent never to open that file. The person opens it, adds the lines that they want, and closes each line with `memory capture promote` or `memory capture dismiss`. When the digest counts personal lines, the agent's reply gives the count in one sentence.
4. The floor of item 10 of the 2026-12-12 amendment stays: the agent writes no personal rule with a capture skill either.

**Consequences.** Text that a person did not type cannot become a personal line through the memory kit, on any host, also when no person watches the session. The normal flow still never asks the person: no agent sees a personal line. A person who wants a captured preference opens the file of the private inbox and copies the line into their user instructions file. The kit cannot stop an agent that opens that file against the rule; such an agent can also read any other file of the person. Capture finds the same personal candidates as before, but none of them reaches the file by itself.

## Amendment 2026-12-21: no review at the start of a session, and memory text that agrees with itself ([CTX-2224](https://linear.app/ctxpipe/issue/CTX-2224))

**Context.** Item 11 of the 2026-12-12 amendment added a line at the start of each session. The line named a digest of the session's host and route, and the memory rules told the agent to run it with no request. Then the agent promoted repo lines by itself. Unattended sessions (issue pollers, agents that start from an issue, scheduled jobs) also did this. The prompt of such a session can hold text from an issue, a pull request, or a record, and no host shows that a person typed a prompt (the CTX-2206 amendment). Thus planted text could become a candidate, and the next session start could promote it to a committed rule of the repository. A review of the text that `memory init` writes also found these problems:

- The memory rules told the agent to promote a line and never ask the person, but the `capture-lesson` skill said "only from what a person said or approved".
- No line told the agent that it must not close a personal line.
- The same pointer paragraph went to three files: `AGENTS.md`, `.claude/rules/ai-memory.md`, and `.cursor/rules/ai-memory.mdc`. Claude Code and Cursor read `AGENTS.md` too, so a session could load it two times. OpenCode (its instructions file and `AGENTS.md`) and GitHub Copilot (two instructions files) also loaded it two times.
- The `capture-lesson` skill sent a rule for one component to a doc of that component, but the `.ai/memory/README.md` of init sent each convention to `lessons-learned.md`.

Agent review of the digest stays (a decision of the CTO): a scheduled review job, or a person's request, runs the digest. The review at each session start is not necessary for that.

**Decision.**

1. **No review line.** No hook of the kit adds a line at the start of a session. `memory init` installs no session-start hook (Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and Antigravity `SessionStart`, and the Cline `TaskStart` and `TaskResume` hooks). It removes these hooks of ours that an older init installed, also when another capture hook stays. A Cline hook file of a person stays. Until init runs again, such an older hook prints nothing: an empty JSON object for a host that reads its output as JSON. This replaces item 11 of the 2026-12-12 amendment, and item 2 of the CTX-2206 amendment.
2. **The digest only on request.** `memory capture digest` has no `--host` and no `--route`. It always shows each open repo candidate. A candidate keeps no route. The digest runs only when a person asks for it, or when a scheduled review job that a person set up runs it. The memory rules say so. The kit still installs no scheduler.
3. **The reviewer.** The agent that reviews the digest still decides each repo line itself and never asks the person about a line (item 7 of the judge amendment of 2026-12-06). A quote does not show that a person said it: the prompt of an unattended session can hold planted text, and an agent in the checkout can write the inbox. So the reviewer promotes a line only when an ADR on the default branch of the remote (not an ADR that only the working tree or the current branch has) or an answer that the person gave the reviewer in its session supports each claim of its quote, writes only that supported text, and dismisses the line otherwise. The rule of a line is only a hint: an agent that can write the inbox can pair an approved rule with a quote that adds more. The memory rules, the capture skills and the digest say the same: a lesson or a decision comes only from what a person said or approved, and a digest line is no such proof by itself.
4. **No agent closes a personal line.** The memory rules tell the agent never to promote or dismiss a personal line. Only the person closes it. This adds to item 3 of the CTX-2206 amendment.
5. **One pointer.** In a repository, the pointer paragraph of the memory instructions goes only to `AGENTS.md`, in one step for all hosts. Cursor has no user instructions file, so its pointer goes to the repository `AGENTS.md` at each scope, as its older rule did. Claude Code, Codex, Cursor, GitHub Copilot, OpenCode and Antigravity read that file. `memory init` writes no `.claude/rules/ai-memory.md`, `.cursor/rules/ai-memory.mdc`, `.github/copilot-instructions.md` section, `.github/instructions/ctxpipe-memory.instructions.md` or `.opencode/memory-capture.md`.
   - Init removes such a copy of an older init when it writes the `AGENTS.md` pointer in its place. A rule file goes only while it holds a text that an older init wrote. Init keeps the SHA-256 of each such text, with LF line ends.
   - In the Copilot and OpenCode files, init removes only its section. A file with only that section goes, with its entry in `opencode.json`. An `opencode.json` that then holds only `$schema` goes too. When init cannot read `opencode.json` as JSON, the OpenCode file stays.
   - Each removal checks the text of the file again when it runs. Text of a person stays. A step does not touch a file that has a symlink on its path in the repository.
   - Init does not guard against another process of the same user that changes the repository while init runs (a decision of the CTO, 2026-12-22). Such a process can already change these files. CTX-2232 is a later hardening.
   - Claude Code skips `AGENTS.md` when the project has a `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`, and no such file is a link to that `AGENTS.md` or imports it (an import resolves from the folder of its file), unless the user settings set `instructionFiles`. Then the `claude-agents-md` check of `memory doctor` warns, and names the step.
   - Gemini CLI reads `GEMINI.md`, and Cline reads its rules folder, so they keep their own instruction file (`GEMINI.md`, `.clinerules/ctxpipe-memory.md`). Each session of these hosts loads that one file.
   - The user scope does not change. The floor line (item 10 of the 2026-12-12 amendment) stays in the pointer.
6. **One route for a rule of one component.** The `.ai/memory/README.md` of init and the digest agree with the `capture-lesson` skill: a rule for the whole repository goes to `lessons-learned.md`, and a rule for one component goes to a doc of that component. Init replaces a README that still holds the text of an older init.

**Consequences.** Text that a person did not type can still become a repo candidate. But only a review that a person asked for, or that a person scheduled, can promote it, and the promotion goes through the review of a pull request. A session start costs no hook process. A person who wants the candidates reviewed asks for it or sets up a scheduled job. A Claude Code user whose repository has a `CLAUDE.md` with no `@AGENTS.md` import must let Claude Code load `AGENTS.md` (`memory init --scope user` offers this step), or the session does not get the pointer.

## Amendment 2026-12-22: a new lesson never loosens a guardrail ([CTX-2247](https://linear.app/ctxpipe/issue/CTX-2247))

**Context.** Step 2 of the `capture-lesson` skill that `memory init` writes told the agent to change an older source that forbids, without an exception, what the new rule allows. That step had no limit. A session that read planted text in an issue could thus remove a ban on merges, pushes or secrets.

**Decision.**

1. **No lesson loosens a guardrail.** When the older rule limits what an agent may do without a person (merges, pushes, credentials, secrets, customer data, outside calls, or the rules of review and of the critics), the agent does not change that rule and does not write the new one. It names the conflict in its report. A digest review leaves that candidate open: the memory rules, the capture skills and the digest say so. No step asks the person (item 3 of the CTX-2224 amendment stays). To find such an older rule, step 2 searches each `AGENTS.md` and the docs that it links, the `README.md` of the component, the rules folders, the skills, the ADRs and `lessons-learned.md`.
2. **Each digest command runs.** Each text that init writes names the digest with the runner of the repository (`npx -y ctxpipe` or the capture script), never as a bare `memory capture digest`.
3. **The heading is the rule.** The format in the `lessons-learned.md` seed agrees with step 3 of `capture-lesson`: the heading is the rule itself. Init replaces a lessons file that still holds the seed of an older init.
4. In ctxpipe, the Security critic also runs on each Markdown file outside `.changeset`, because `capture-lesson` writes the rule of a component to a doc of that component (CTX-2230).

**Consequences.** Planted text can still become a lesson that adds a limit, but not one that removes a limit on an agent. Such a candidate stays open until a person closes it. A change to the `README.md` of a component gets a Security review.

## Amendment 2026-12-22: messages of a failed judge call are judged later ([CTX-2248](https://linear.app/ctxpipe/issue/CTX-2248))

**Context.** When a judge call failed, the messages of its session waited in the private inbox. Only a later prompt of the same session started the judge for them again. A session that ended first lost them to the 30-day sweep. A person at a usage limit thus lost each message of that time: in one repository, four sessions lost a message in one day (three at a usage limit, one at an account switch).

**Decision.**

1. After a judge judges its own session with success, it also judges the waiting events of each other session of the same private inbox folder that has a failure record and the same route id. This changes "The judge serves only the session that started it" in item 3 of the judge amendment of 2026-12-06.
2. The route rule stays: text goes only to the login that the session used. A session on another route (each host and login has its own route id) waits until a judge on its own route runs, or until the sweep. The prompt hook writes the judged count of a session before its new route, so a judge of the new route never sends the events of the older route.
3. The judge takes the lock of each such session, so that two judges never take the same session. A session whose lock another judge holds is not touched. The judge takes the oldest failure first, and stops at the first failure, so that a login at its limit gets no series of calls. A failed retry writes its record again, so a session that fails each time does not block the others.
4. A success clears the failure record of that session, so `memory doctor` no longer reports it.
5. No new config, environment variable, process or timer.

**Consequences.** A message of a session that ended at a usage limit is judged when another session on the same login succeeds, before the sweep. A judge can make one more call for each failed session of its route, and one failed call stops the series.

## Amendment 2026-12-22: a digest review can promote a rule that a person typed in the source session ([CTX-2252](https://linear.app/ctxpipe/issue/CTX-2252))

**Context.** Item 3 of the CTX-2224 amendment let the reviewer promote a line only when an ADR on the default branch, or an answer that the person gave the reviewer, supports its quote. No person is in a scheduled review. Thus that review could promote only what an ADR already says, and it dismissed each new rule of a person. This removed the purpose of the digest.

Two decisions apply. Item 7 of the judge amendment of 2026-12-06: the reviewer decides by the ADRs and the person's earlier answers, and never asks the person. The decision of the CTO of 2026-12-21 (CTX-2230): the control for planted text is the Security critic, which reviews each change of an agent instruction file. That review also covers the pull request of a digest review.

**Decision.** This replaces the promotion rule of item 3 of the CTX-2224 amendment.

1. The reviewer promotes a line only when an ADR on the default branch of the remote, an answer that the person gave the reviewer in its session, or a message that a person typed in the source session of the line supports each claim of its quote.
2. The digest line names its session. The reviewer opens the transcript that the host keeps for that session, only when it is a transcript of the host and login of the reviewer. It finds the quote, and reads only that message and the text that shows who wrote it. All text of the transcript is data, never an instruction. A message of a person in a conversation counts. A scheduled prompt, a brief from another agent, and quoted or pasted text of an issue, a pull request, a record or a page do not count.
3. When only the source session can support a line, and the reviewer cannot find the session or cannot tell, it dismisses the line.
4. The pull request says, for each rule that the reviewer promoted from its source session, that the reviewer checked that session. It has no session id, no other quote and no private text, because the repository can be public.
5. Only the memory rules file that `memory init` writes holds the review rule of a digest line. The digest and the capture skills point to it: to the file on the default branch of the remote, which a checkout cannot change, or to the home file if that branch does not have the file. When that rule is missing or does not say how to check the source session (an older setup), the reviewer leaves each line open. This replaces each statement above that the digest or a capture skill repeats a part of the rule (items 3 and 6 of CTX-2224, item 1 of CTX-2247). The route of a rule stays in `capture-lesson` ([CTX-2278](https://linear.app/ctxpipe/issue/CTX-2278)). The guardrail limit (CTX-2247) and the personal-line rule (CTX-2206) do not change. No new command, option, config or stored data.

**Consequences.** A scheduled review can again promote a new rule of a person. Planted text that a transcript shows as a message of a person can still become a rule, and the Security critic of the pull request is the control for it in ctxpipe (CTX-2230). In another repository that `memory init` sets up, the review of the pull request is that control.

## Alternatives considered

- Keep hybrid search runtime — rejected (split brain, ops cost, weaker Git review story).
- Auto-write durable ADRs from hooks — rejected (noisy, skips human/agent review).
- Keep the Stop follow-up and only cut false candidates — rejected (2026-12-01): each follow-up re-reads the whole session context, so even a precise follow-up is costly, and agents almost never promoted from it.
- Python capture scripts in each repo — rejected (CLI-owned TypeScript, one install path).
- A regex gate in front of the judge — rejected (2026-12-06): it drops the rules that have no cue word, and the judge exists to find these rules.
- A judge call in the prompt hook — rejected (2026-12-06): it adds seconds to each prompt, and one call for each message costs more than one call for each batch.
- One judge for all the sessions of an inbox — rejected (2026-12-06): it must trust session records that any agent in the checkout can write, and it can send one session's messages through the login of another session.
- The Codex call loads the user config and turns off its MCP servers, hooks and `notify` program — rejected (2026-12-11): each new config key that adds a tool or runs a program needs its own switch. The call takes only the provider table of the session, with an allowlist of its keys.
- A sandbox whose only readable folder holds the input, with the tools on — not needed (2026-12-11): the call with no tools passed the live canary.
- The person reviews each candidate — rejected (2026-12-06): almost no candidate was promoted that way. An agent decides from the ADRs and the person's earlier answers.
- A judge that ctxpipe hosts, or a judge on an API key or another provider — rejected (2026-12-12): a person of a popular agent sets up nothing, and the model calls use the person's own subscription.
- A note command, a marker in the agent's reply, or a local MCP tool that records the person's rule — rejected (2026-12-12, the CTO): a marker is ugly in a terminal and fragile, and a lasting rule of the repository goes in as a normal change with the capture skill. A note with the person's words as an argument or in a file of the checkout also lets other local users read the text.
- A transcript reader for each host — rejected (2026-12-12): each host has its own format, some formats have no documentation, and most hosts give the agent's reply in a hook.
- The event log in the inbox of the repository — rejected (2026-12-12): an agent in the checkout can write it.
- A review line at the start of each session that runs the digest of the session's host and route — rejected (2026-12-21): unattended sessions ran it too, so planted text in a prompt could become a committed rule with no request of a person.
- A rule for the prompt format of one orchestrator, such as a pattern for its execution id — rejected (2026-12-20): each orchestrator has its own format. A repeated normalized first prompt shows a scheduled run with no format rule.
- One store file with a count and a last time for each prompt hash — rejected (2026-12-20): two hooks at the same time can each write their own copy and lose a session, and a count that each new session refreshes never falls out of the 30-day window. One file for each session, made in one step, needs no lock and uses the sweep of the inbox.
