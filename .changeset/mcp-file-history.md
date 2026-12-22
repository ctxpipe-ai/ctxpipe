---
"@ctxpipe/aws-cdk": minor
---

feature: **MCP:** The new read tool `file_history` gives the pull requests that changed a file or a folder, merged or closed without a merge, each with its reason and its linked issues, chat threads and docs. After the upgrade, it returns `workspace_not_ready` until ctxpipe has built the knowledge index of the Workspace again, which starts on its own.
