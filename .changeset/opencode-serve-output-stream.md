---
"@ctxpipe/aws-cdk": patch
---

fix: **Workspace chat:** The backend no longer keeps the error output of a chat sandbox server for the life of the server, so its memory does not grow with that output. It reads all of the output and keeps none of it after the server starts.
