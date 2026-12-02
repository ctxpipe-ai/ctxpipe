---
"@ctxpipe/aws-cdk": patch
---

fix: Workspace chat no longer waits 1 to 3 minutes before its first model call when the Workspace repository has its own OpenCode config, such as a local plugin in `.opencode/plugins/`. OpenCode installed its plugin package with npm into the `.opencode/` folder of the clone and waited for the install. On a self-hosted sandbox, that install went through Agent Vault to the npm registry. Now the chat's OpenCode reads no config from the Workspace clone: no `opencode.json`, no `.opencode/` folder, and no `AGENTS.md` or `CLAUDE.md` prompt file. Ingest already worked this way.
