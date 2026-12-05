---
"ctxpipe": patch
---

fix: `ctxpipe init`, `doctor` and `mcp add` no longer hang when an agent CLI does not answer `--version`. The probe stops after 5 s and counts the agent as found, and `doctor` says that the probe did not answer.
