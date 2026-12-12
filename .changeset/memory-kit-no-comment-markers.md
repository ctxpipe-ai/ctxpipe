---
"ctxpipe": patch
---

improvement: `memory init` no longer fences its block in `AGENTS.md` and the other instruction files with HTML comments. Each file gets a plain `## Local memory (ctxpipe)` section that points to the memory instructions; at user scope these are in `~/.agents/rules/ai-memory.md`. `memory init` replaces the fenced block of an older CLI and keeps each other line of the file.
