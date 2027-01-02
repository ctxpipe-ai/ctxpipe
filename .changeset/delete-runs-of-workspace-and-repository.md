---
"@ctxpipe/aws-cdk": patch
---

fix: **Workspaces:** the delete of a Workspace or a repository also deletes the history of its background jobs, in the hours after the delete. A job that also worked for another Workspace stays with that Workspace.
