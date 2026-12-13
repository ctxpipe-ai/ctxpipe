---
"ctxpipe": minor
---

improvement: In Claude Code and Codex, memory capture writes each message of the person that goes to the judge to a private inbox. In Claude Code and Codex, a hook after each reply keeps the end of that reply for the judge. The judge reads only these events, not the host transcript, and it runs only on the subscription login of the session. A Claude Code hook that another agent runs uses the cues. A personal candidate stays in the private inbox.
