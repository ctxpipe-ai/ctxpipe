---
"ctxpipe": patch
---

improvement: The memory instructions tell the agent to read the whole list of lesson headings and not to cut it with `head` or `tail`. Before, an agent often listed only the first 80 headings, and it did not see a rule after that line. Run `npx ctxpipe memory init` again to get the new text.
