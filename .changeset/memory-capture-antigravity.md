---
"ctxpipe": minor
---

improvement: `memory init --agents antigravity` installs memory capture for the Antigravity CLI, app and IDE. It writes a hook group to `.agents/hooks.json`, which gives the person's latest prompt to the cues and adds the session-start count line. The memory instructions go to `AGENTS.md`. `init` writes the ctxpipe MCP server to `.agents/mcp_config.json` (or `~/.gemini/config/mcp_config.json`) with `serverUrl`; for an API key, it prints the entry. The wizard and `ctxpipe doctor` also find Antigravity by its VS Code extension or by the data folder of its app, CLI or IDE, with no `agy` command on the `PATH`. Antigravity has no judge: it uses the cues.
