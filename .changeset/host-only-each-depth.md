---
"@ctxpipe/aws-cdk": patch
---

fix: **Workspace files:** the guard on the settings and source folders covers them at each depth. Change a file in `.ctxpipe/` or `sources/<provider>/` through a pull request, also when the folder is below another folder.
