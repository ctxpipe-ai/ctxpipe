---
"ctxpipe": patch
---

improvement: In Claude Code, memory capture now judges your messages with a small Claude model after the turn. It uses your own `claude` command and login, so it needs no API key. The prompt hook starts the judge in the background, and the judge never blocks a turn. A candidate keeps your own words and a one-line rule. The candidate inbox is now in the main checkout, also from a linked worktree. `memory doctor` shows when the judge failed. Other agents use the rule cues as before. Claude Code uses them too when `claude` is not on the `PATH`, or when a project settings file or a launch flag changes the provider.
