---
"@ctxpipe/aws-cdk": patch
---

fix: **Chat:** The chat agent of a Workspace can again search its knowledge, look up its graph and read the code of its repositories. Before, each of these tool calls failed with an "expected object" error.
