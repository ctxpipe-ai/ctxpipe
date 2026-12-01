---
"ctxpipe": minor
---

improvement: `memory init` turns off the agent's own memory in the repository, so that `.ai/memory` is the one agent memory. It sets `"autoMemoryEnabled": false` in `.claude/settings.json` (Claude Code auto memory) and `memories = false` under `[features]` in `.codex/config.toml` (Codex memories). It changes `.codex/config.toml` only when the file has no `features` setting or a plain `[features]` table with no `memories` key; for each other form it names the step for you to do. The wizard asks first, and the plan names each change. To keep them on, use `--keep-host-memory` (also with `init --memory`). Init changes no home file and deletes no existing notes. `memory doctor` warns when one of them is still on for a host that the repository uses (a capture hook, or a `.claude/` or `.codex/` folder); for Codex it counts the project setting only in a trusted project. A second `memory init` run no longer adds a blank line after the Codex hooks block.
