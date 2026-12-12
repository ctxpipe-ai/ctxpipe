---
"@ctxpipe/aws-cdk": patch
---

fix: When a workspace chat turn fails, its error is the last event of the stream. Before this change, a file change in the sandbox at the end of the turn could send a sandbox file event after the error.
