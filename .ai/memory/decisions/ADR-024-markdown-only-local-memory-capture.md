# ADR-024: Markdown-only local memory with candidate-first capture

**Status:** Accepted | **Date:** 2026-08-11 | **Tags:** memory, cli, agents, hooks, local-first

**Supersedes:** [ADR-021](ADR-021-local-agent-memory-agentmemory-hybrid-mcp-proxy.md)

**Amended by:** [ADR-037](ADR-037-committed-memory-reaches-the-graph.md) — memory is committed with its work, the pull request description is the work summary, and `sessions/` is only for work with no pull request. The 2026-12-01 amendments below (CTX-1853): the Stop hook does not continue a turn, and the inbox is reviewed on request; capture records only a person's prompt that states a rule or a correction. The 2026-12-06 judge amendment below (CTX-1849): a small model judges the person's messages after the turn, the inbox is in the main checkout, and an agent reviews a digest.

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
   - For Codex, the call loads the user config and uses the `model_provider` that the transcript records for the session. When the project config sets a provider key, capture uses the cues for that session. The same applies when a launch flag of the host process selects a profile, a config value or a local provider.
   - When capture cannot read the route of a session, it uses the cues for that session.
   - The judge reads the account of the host login when it starts: the account id in the Claude Code config, or in the Codex auth file. Before each call, it reads that id again. When the id has changed or is missing, the judge stops with no call.

   The call turns off tools, MCP servers, hooks and the saved session. It runs in an empty folder, so it loads no project instructions. Capture uses the cues as before in each of these cases:
   - The host is not Claude Code or Codex.
   - The hook payload names no transcript.
   - The host CLI is not on the `PATH`.

   The cues get no more tuning.

   **Codex, 2026-12-06 ([CTX-1849](https://linear.app/ctxpipe/issue/CTX-1849)).** No flag of `codex exec` is known to turn off its shell tool: `--sandbox read-only` still lets the tool read the files of the user. The judge's input holds the agent's text, which can carry injected text. So Codex sessions use the cues until a `codex exec` call with no tools can be shown.
5. **What goes where.** The judge sends three things to the model vendor of the host: the person's own messages, the session task, and the end of the agent's previous messages. It sends them through the host's own CLI, provider and login, which already received the session. The secret patterns of capture redact the text before the judge sends it. Nothing goes to ctxpipe.
6. **The inbox is in the main checkout.** Capture writes the inbox to `.ai/memory/events/` of the main checkout, also from a linked worktree. The main checkout is the parent of the git common dir when that dir is the `.git` folder of a checkout. Otherwise (a bare repository or a separate git dir), the inbox stays in the current worktree. So an archived worktree does not lose its candidates.
7. **An agent reviews a digest.** `memory capture digest` prints each open candidate as one ready line. A line has the rule, the quote, the class, the scope, the destination, the source session and the date. A cue candidate shows its excerpt as the rule. A `repo` line names the capture skill to use. A `personal` line names the host's user instructions file. `memory capture summary` prints the same digest. The agent that runs the digest promotes a line only when the quote states a lasting rule. It decides by the repository's ADRs and the person's earlier answers. Otherwise it dismisses the line. It writes the promoted text from the quote, not from the model's rule. The rule is only a hint, because the model also read the agent's text. It never asks the person about a line. Its report to the person lists each line that it added to the user instructions file. Thus the person sees each change to a file that applies to every project. A `repo` line goes through the review of its pull request.

**Consequences.** Capture finds plain-fact rules that have no cue word, and it sends a person's preference to the user instructions file more often. A judged rule arrives after a batch of messages or an idle period, not at once. A detached judge process waits while its session runs. Each session costs a small model call through the host's login. A host with no CLI on the `PATH` keeps the cue capture and its lower recall.

## Alternatives considered

- Keep hybrid search runtime — rejected (split brain, ops cost, weaker Git review story).
- Auto-write durable ADRs from hooks — rejected (noisy, skips human/agent review).
- Keep the Stop follow-up and only cut false candidates — rejected (2026-12-01): each follow-up re-reads the whole session context, so even a precise follow-up is costly, and agents almost never promoted from it.
- Python capture scripts in each repo — rejected (CLI-owned TypeScript, one install path).
- A regex gate in front of the judge — rejected (2026-12-06): it drops the rules that have no cue word, and the judge exists to find these rules.
- A judge call in the prompt hook — rejected (2026-12-06): it adds seconds to each prompt, and one call for each message costs more than one call for each batch.
- One judge for all the sessions of an inbox — rejected (2026-12-06): it must trust session records that any agent in the checkout can write, and it can send one session's messages through the login of another session.
- The person reviews each candidate — rejected (2026-12-06): almost no candidate was promoted that way. An agent decides from the ADRs and the person's earlier answers.
