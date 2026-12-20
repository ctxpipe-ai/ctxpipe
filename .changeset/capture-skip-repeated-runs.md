---
"ctxpipe": patch
---

improvement: Memory capture skips a repeated run of a scheduled agent. When two earlier sessions started with the same prompt (ids, numbers and dates do not count), capture sends no judge call for the next one. The private inbox keeps only hashes of these prompts. `memory doctor` shows the count of skipped runs.
