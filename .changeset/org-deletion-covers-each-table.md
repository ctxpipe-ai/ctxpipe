---
"@ctxpipe/aws-cdk": patch
---

fix: **Organizations:** the delete of an organization also deletes its remaining data, for example its sandboxes and workflow runs. The delete of a Workspace also deletes the change records of its chats, its merge lease and its waiting merges. The next deploy starts an unfinished delete of an organization again.
