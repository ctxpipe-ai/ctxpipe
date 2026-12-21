---
"ctxpipe": patch
---

improvement: `memory init` no longer fences its block in `AGENTS.md` and the other instruction files with HTML comments. Each file gets a plain `## Local memory (ctxpipe)` section that points to the memory instructions. At user scope the instructions are in `~/.agents/rules/ai-memory.md`, and the Claude Code user rule imports that file with an `@` line, so Claude Code loads it at the start of each session with no tool call and no prompt. `memory init` replaces the fenced block of an older CLI and keeps each other line of the file.
