---
"ctxpipe": patch
---

improvement: At user scope, `memory init` sets the Claude Code user setting that loads `AGENTS.md` beside `CLAUDE.md` (`pluginConfigs."cc-plugin-agents-md@builtin".options.instructionFiles`). A value that you set stays, and `--keep-claude-instruction-files` skips the step. `memory doctor` reports in one line when the `AGENTS.md` of the repository has its own instructions and your user settings do not set the value.
