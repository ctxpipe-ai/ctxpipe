---
"ctxpipe": patch
---

fix: at user scope, the Claude Code memory rule imports `~/.agents/rules/ai-memory.md` with an `@` line. Claude Code loads the instructions at the start of each session, with no tool call and no permission prompt.
