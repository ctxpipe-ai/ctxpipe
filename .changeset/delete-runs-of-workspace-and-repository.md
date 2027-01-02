---
"@ctxpipe/aws-cdk": patch
---

fix: **Workspaces:** the delete of a Workspace or a repository also deletes the history of its background jobs, in the hours after the delete. The history that another Workspace still uses stays with that Workspace.
