---
"ctxpipe": minor
---

improvement: In Devin, the Claude Code session-start hook adds a memory review line as Devin context. The line gives the count of the open candidates, for a review that the person asks for. Devin captures through the Claude Code hooks, and it has no judge. When the Claude Code hook runs in Devin, Cursor or GitHub Copilot, `memory doctor` names why the session uses the cues.
