---
"ctxpipe": patch
---

fix: **CLI:** The `capture-lesson` skill that `ctxpipe memory init` writes no longer lets a new lesson remove a limit on what an agent may do without a person (merges, pushes, credentials, secrets, customer data, outside calls, review rules): the agent names the conflict and leaves the candidate open. Each written digest command now runs in a repository with a capture script, and the `lessons-learned.md` heading format is the rule itself. Run `ctxpipe memory init` again to get the new text.
