---
"ctxpipe": minor
---

improvement: **Memory:** The memory instructions tell the agent to list the lesson headings (`grep '^### ' .ai/memory/lessons-learned.md`) before a non-trivial task, and to read each rule that fits. The `capture-lesson` skill writes each heading as the rule, and sends a rule for one component to a doc of that component. `memory doctor` warns when the `AGENTS.md` files of one session come near 32 KiB, the size that Codex reads.
