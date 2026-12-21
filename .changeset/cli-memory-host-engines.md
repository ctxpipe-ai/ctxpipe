---
"ctxpipe": minor
---

improvement: **Memory:** `memory init` turns off Claude Code auto memory and Codex memories in the repository, so that `.ai/memory` is the one agent memory. With `--scope user` or `both`, it also does this in your user settings, and it sets the Claude Code setting that loads `AGENTS.md`. It keeps a value that you set. `--keep-host-memory` keeps the host memory on, and `--keep-claude-instruction-files` skips the `AGENTS.md` setting.
