---
"ctxpipe": patch
---

improvement: In Claude Code and Codex, memory capture now judges the person's messages with a small model of the host after the turn, through the host's own CLI and login (`claude -p` or `codex exec`), so it needs no API key. The prompt hook starts the judge as a detached process, and the judge never blocks a turn. A candidate keeps the person's quote and a one-line rule. The inbox is now in the main checkout, also from a linked worktree. `memory doctor` shows the judge's failures. When the host CLI is not on the `PATH`, or a project file or a launch flag can change the provider of the session, capture uses the rule cues as before.
