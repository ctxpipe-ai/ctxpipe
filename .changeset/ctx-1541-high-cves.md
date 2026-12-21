---
"ctxpipe": patch
---

fix: **CLI:** For `ctxpipe auth login`, the CLI always prints the code, and the approval page approves only when the person presses Approve (GHSA-q84f-53jg-9ppm). Approve only a login that you started in your own terminal, after you compare the code.
