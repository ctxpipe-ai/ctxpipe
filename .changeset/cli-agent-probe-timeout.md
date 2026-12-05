---
"ctxpipe": patch
---

fix: `ctxpipe init`, `doctor` and `mcp add` no longer hang when an agent CLI does not answer `--version`. The probe stops after 5 s. `doctor` lists the agent and says that its probe did not answer, and `mcp add` shows the agent's command for you to run instead of running it.
