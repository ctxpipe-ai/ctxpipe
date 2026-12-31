---
"@ctxpipe/aws-cdk": patch
---

fix: **Workspaces:** you can publish a chat that removes merge markers from the front matter of a file. Before, Sync and Create PR refused the fix, because ctxpipe could not read the fields of the damaged file and took them for new ones.
