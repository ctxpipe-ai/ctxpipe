---
"@ctxpipe/aws-cdk": minor
---

feature: **MCP:** The new read tool `file_history` says why a file is the way it is. Give it the path of a file or a folder. It gives the pull requests that changed it, newest first, also the ones that were closed without a merge. Each one has the start of its description, and the issues, chat threads and docs that it links to. It follows a merged rename. After the upgrade, ctxpipe builds the knowledge index of each Workspace again on its own, with the stored vectors, and `file_history` returns `workspace_not_ready` until that is done.
