---
"@ctxpipe/aws-cdk": patch
---

fix: The code search service gives no search pattern, org id or repository id in the command line of an indexer, `zoekt-index` or `ast-grep`, which other processes in the container can read.
