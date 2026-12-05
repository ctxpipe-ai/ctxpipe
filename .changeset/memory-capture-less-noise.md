---
"ctxpipe": patch
---

fix: Memory capture keeps fewer prompts that are not rules. A cue no longer matches in a code fence, a `>` quote line, or a quoted string. A cued question is not a rule. A cued sentence that is limited in time ("now", "yet", "today") or names a ticket or a pull request is not a rule either. A correction ("I told you", "as I said") still is. Capture also skips a prompt that is a JSON object or a relayed tracker comment.
