---
"ctxpipe": minor
---

improvement: **Memory:** `memory init` turns off Claude Code auto memory and Codex memories, in the repository and at user scope, so that `.ai/memory` is the one agent memory. At user scope, it also sets the Claude Code setting that loads `AGENTS.md`. It keeps a value that you set, and `--keep-host-memory` keeps the host memory on.
