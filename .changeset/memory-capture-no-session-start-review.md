---
"ctxpipe": patch
---

fix: No memory hook adds a line at the start of a session, so an unattended session no longer reviews memory candidates and promotes repository rules with no request. Text from an issue or a pull request in such a session could become a committed rule that way. `memory capture digest` has no `--host` and `--route` options. Run it when you ask for a review, or from a scheduled review job. `memory init` removes the session-start hooks of an older init. The memory instructions now say that no agent promotes or dismisses a personal line, and they agree with the `capture-lesson` skill and the `.ai/memory/README.md` that init writes. In a repository, the pointer to the memory instructions is only in `AGENTS.md`: init removes `.claude/rules/ai-memory.md` and `.cursor/rules/ai-memory.mdc`. `memory doctor` warns when a `CLAUDE.md` can make Claude Code skip `AGENTS.md`.
