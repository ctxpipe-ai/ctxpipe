---
"ctxpipe": minor
---

improvement: Agents find your team's rules before they start. The memory block in `AGENTS.md` now tells the agent to list the lesson headings (`grep '^### ' .ai/memory/lessons-learned.md`) before a non-trivial task and to read each rule that fits. The `capture-lesson` skill writes each heading as the rule, with the words of the task. It also sends a rule for one component to a doc of that component, not to an `AGENTS.md`, and it changes an older rule or skill that says otherwise instead of adding a contradiction. `memory doctor` has two new checks: it warns when the `AGENTS.md` files that one session loads come near 32 KiB (all that Codex reads), and when a lesson heading names a topic and not a rule.
