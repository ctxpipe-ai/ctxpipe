---
"ctxpipe": patch
---

fix: **CLI:** When a memory judge call fails (for example at a usage limit), the messages of that session are no longer lost when the session ends first. The next judge that succeeds on the same login also judges them.
