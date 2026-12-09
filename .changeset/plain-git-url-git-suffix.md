---
"@ctxpipe/aws-cdk": patch
---

fix: Code search indexes a repository on gitlab.com and on other git hosts that redirect a repository URL with no `.git` to the URL with `.git`. Before, each clone of such a repository failed with HTTP 301.
