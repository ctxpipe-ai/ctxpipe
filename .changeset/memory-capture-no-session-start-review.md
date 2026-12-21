---
"ctxpipe": patch
---

fix: **Memory:** No memory hook starts a review of memory candidates at the start of a session, so text from an issue or a pull request in an unattended session cannot become a repository rule that way. `memory init` removes these hooks and the older copies of the memory pointer, which now is only in `AGENTS.md`.
