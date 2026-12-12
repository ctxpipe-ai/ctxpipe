---
"ctxpipe": minor
---

improvement: Memory capture in Claude Code and Codex writes each message of the person to a private inbox of the person, and a hook after each reply keeps the end of that reply for the judge. The judge reads only these events, not the host transcript, and it runs only on the subscription login of the session. A Claude Code hook that another agent runs uses the cues. A personal candidate stays in the private inbox.
