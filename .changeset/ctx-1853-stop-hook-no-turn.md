---
"ctxpipe": minor
---

improvement: Memory capture no longer adds a turn at the end of an agent turn. The Stop hook only records candidates. Run `npx ctxpipe memory capture summary` to review the open candidates when you want. `memory status` and `memory doctor` show the number of open candidates and the uncommitted memory files.
