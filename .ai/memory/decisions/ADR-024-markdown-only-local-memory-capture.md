# ADR-024: Markdown-only local memory with candidate-first capture

**Status:** Accepted | **Date:** 2026-08-11 | **Tags:** memory, cli, agents, hooks, local-first

**Supersedes:** [ADR-021](ADR-021-local-agent-memory-agentmemory-hybrid-mcp-proxy.md)

**Amended by:** [ADR-037](ADR-037-committed-memory-reaches-the-graph.md) — memory is committed with its work, the pull request description is the work summary, and `sessions/` is only for work with no pull request. The 2026-12-01 amendments below (CTX-1853): the Stop hook does not continue a turn, and the inbox is reviewed on request; capture records only a person's prompt that states a rule or a correction.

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
- This monorepo’s project hooks run `.agents/hooks/memory-capture.sh`: `bun packages/cli/src/cli.ts` directly (no Turbo). If bun is missing, Turbo `build --filter=ctxpipe` must succeed, then `node packages/cli/bin/ctxpipe.js`. Failed/missing Turbo fail-opens (`{}`) instead of executing unverified `dist`. Never `npx ctxpipe` for Cursor or Claude in this checkout. Published `npx -y ctxpipe` is the customer install path and only picks up capture fixes after a CLI release.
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

## Alternatives considered

- Keep hybrid search runtime — rejected (split brain, ops cost, weaker Git review story).
- Auto-write durable ADRs from hooks — rejected (noisy, skips human/agent review).
- Keep the Stop follow-up and only cut false candidates — rejected (2026-12-01): each follow-up re-reads the whole session context, so even a precise follow-up is costly, and agents almost never promoted from it.
- Python capture scripts in each repo — rejected (CLI-owned TypeScript, one install path).
