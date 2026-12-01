---
"ctxpipe": patch
---

fix: `init` and `memory init` do not write over a JSON settings file that is not valid JSON, for example because of a comment or a typo. They change nothing in it and show the manual step. `memory doctor` names each such file.
