---
"ctxpipe": patch
---

feature: **Memory:** In Claude Code and Codex, memory capture judges your messages with a small model in the background. The model runs through your own `claude` or `codex` command and login, so it needs no API key. The call has no tools, and the judge never blocks a turn. The judge reads only your messages and the end of each reply, which hooks keep in a private inbox. It keeps a stated rule, a repeated correction of an agent habit, and a lasting decision that you give as a short answer. Other agents, and a session that changes the model provider, use the rule cues, and `memory doctor` names the reason.
