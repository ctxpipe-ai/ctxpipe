---
"ctxpipe": patch
---

fix: **CLI:** `ctxpipe init`, `doctor` and `mcp add` no longer hang when an agent CLI does not answer `--version`. The probe stops after 5 s, and `doctor` names the agent that did not answer.
