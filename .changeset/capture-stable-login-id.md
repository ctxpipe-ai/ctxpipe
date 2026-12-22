---
"ctxpipe": patch
---

fix: **Memory capture:** The route of the judge stays the same in each Claude Code process of one login. A failed session now gets its judge run from a later session, and a resumed session keeps its waiting messages.
