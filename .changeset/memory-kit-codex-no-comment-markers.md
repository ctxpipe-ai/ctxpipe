---
"ctxpipe": patch
---

improvement: `memory init` no longer fences the Codex capture hook in `.codex/config.toml` with `# BEGIN/END ctxpipe-memory-capture` comments. It finds its hook entry by its command, replaces the fenced block of an older CLI, and keeps each other line of the file.
