---
"ctxpipe": minor
---

improvement: In GitHub Copilot (VS Code and Copilot CLI), a session-start hook adds a memory review line as Copilot context. The line gives the count of the open candidates, for a review that the person asks for. Copilot has no judge: its hook gives no reply text, and its headless CLI cannot show that a call has no tools.
