# ADR-024: Markdown-only local memory with candidate-first capture

**Status:** Accepted | **Date:** 2026-08-11 | **Tags:** memory, cli, agents, hooks, local-first

**Supersedes:** [ADR-021](ADR-021-local-agent-memory-agentmemory-hybrid-mcp-proxy.md)

**Amended by:** [ADR-037](ADR-037-committed-memory-reaches-the-graph.md) — memory is committed with its work, the pull request description is the work summary, and `sessions/` is only for work with no pull request. The 2026-12-01 amendment below (CTX-1853): the Stop hook does not continue a turn; the inbox is reviewed on request.

## Context

ADR-021 wired a hybrid path: repo Markdown plus a disposable local search runtime hydrated from `.ai/memory/`. In practice that split the product:

- Curated Markdown (ADRs, glossary, product context) was not the same shape as MCP-saved records.
- CLI `memory init` seeded only a README and an MCP server, not the full harness used in this monorepo.
- Agents needed a clearer, Git-native navigation model without a second search process.

We need durable memory that stays reviewable in Git, works for Cursor and other common coding agents, and is installed the same way for CLI users via `ctxpipe memory init`.

## Decision

1. **Canonical store** is Markdown under `.ai/memory/` only (not public documentation trees).
2. **Navigation** is `index.md` files (root + per subdirectory). Agents update indexes when they add or change durable entries. There is **no** local search daemon and **no** hosted embeddings path for memory recall.
3. **Candidate-first capture:** host lifecycle hooks call `ctxpipe memory capture observe|finalize`. Hooks redact, classify, and append to **gitignored** `.ai/memory/events/`. Hooks never write durable ADRs or lessons.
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

Observe appends JSON lines under `.ai/memory/events/` (`events/YYYY-MM-DD.jsonl`, `candidates.jsonl`, `lifecycle.json` with the promoted and dismissed ids; every other candidate is open). Fields include host, event type, redacted excerpts, classification kind, and suggested destination. Fail-open: capture exits 0 on errors.

## Consequences

- Remove AgentMemory supervisor/hydration/`ctxpipe-memory` MCP from default memory init.
- Retire legacy memory-sync/search/handoff skills in favor of capture/promote skills and the always-apply rule.
- Observe classifies **user prompt and assistant text only**. It must not mint candidates from tool dumps, Stop follow-up prompts, or promotion writes under durable `.ai/memory/` files.
- Cursor project hooks observe **`beforeSubmitPrompt` only** (plus Stop finalize). `afterFileEdit` / `postToolUse` classified MCP schemas, grep output, and test edits as lessons; those events are not installed for Cursor, and a leftover tool-sourced candidate is never open.
- Claude Code hooks observe **`UserPromptSubmit` only** (plus Stop finalize). `PostToolUse` is not installed, and a leftover tool-sourced candidate is never open. `npx ctxpipe memory init` strips a leftover Claude `PostToolUse` capture hook on re-init.
- The Stop hook observes the last assistant message and then prints `{}`. It never continues the turn, on any host (see the amendment below). OpenCode has no end-of-turn handler. The earlier contracts for a Stop continuation (Claude Code and Codex `decision: "block"`, VS Code `hookSpecificOutput`, Cursor `followup_message` with `loop_limit`, the OpenCode `session.idle` message) are retired. [stop-output-contract.md](../research/claude-hooks/stop-output-contract.md) keeps the research.
- This monorepo’s project hooks run `.agents/hooks/memory-capture.sh`: `bun packages/cli/src/cli.ts` directly (no Turbo). If bun is missing, Turbo `build --filter=ctxpipe` must succeed, then `node packages/cli/bin/ctxpipe.js`. Failed/missing Turbo fail-opens (`{}`) instead of executing unverified `dist`. Never `npx ctxpipe` for Cursor or Claude in this checkout. Published `npx -y ctxpipe` is the customer install path and only picks up capture fixes after a CLI release.
- ADR-021 remains historical; new work follows this ADR.
- Backend OpenAI-compatible proxy may remain for other product features; it is not required for local memory recall.

## Amendment 2026-12-01: the Stop hook does not continue a turn (CTX-1853)

**Context.** The baseline of CTX-1852 (2026-10-27 to 2026-12-01, 887 Claude Code sessions) measured the Stop follow-up. That follow-up was the turn that a Stop hook added to show new candidates and uncommitted memory. It was 82% of all memory tokens: about 217k price-weighted tokens for each session, and 4% of all agent tokens. 1,661 follow-up turns ran. Only 5 of them edited a memory file.

**Decision.**

1. The Stop hook (`memory capture finalize`) observes the payload and then prints `{}`. It never blocks the end of a turn and never adds a message. This applies to each host.
2. An agent or a person reviews the inbox only on request: `memory capture summary` prints the open candidates, then `memory capture promote|dismiss <id>` closes them. A summary changes no state. A candidate is open until it is promoted or dismissed. The `surfaced` state and the one-shot rules are removed.
3. `memory status` and `memory doctor` report the number of open candidates and the uncommitted memory files. This replaces the Stop notice of ADR-037 §1.
4. A candidate from a tool event (`PostToolUse`, `postToolUse`, `afterFileEdit`) is never open. Old hook sets wrote such candidates. No template installs a tool hook: the Codex `PostToolUse` observe is removed, and `memory init` replaces the marked Codex block.

**Consequences.** Memory capture adds no turn. The inbox can grow until someone reviews it. An agent that writes memory must remember to commit it: the AGENTS.md rule and the always-apply rule say so, and `memory doctor` shows it.

## Alternatives considered

- Keep hybrid search runtime — rejected (split brain, ops cost, weaker Git review story).
- Auto-write durable ADRs from hooks — rejected (noisy, skips human/agent review).
- Keep the Stop follow-up and only cut false candidates — rejected (2026-12-01): each follow-up re-reads the whole session context, so even a precise follow-up is costly, and agents almost never promoted from it.
- Python capture scripts in each repo — rejected (CLI-owned TypeScript, one install path).
