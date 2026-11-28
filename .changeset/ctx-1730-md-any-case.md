---
"@ctxpipe/aws-cdk": patch
---

fix: The knowledge plane reads a file that ends in `.md` in any case (`.MD`, `.Md`) as a knowledge file. Each Workspace rebuilds its projection one time.
