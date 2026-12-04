---
"@ctxpipe/aws-cdk": patch
---

fix: each codesearch route that changes the data of a repository (index, purge, checkout removal) accepts only the service token of the backend for that operation and that repository. A Workspace token or a read token gets 403. The purge requires a service token bound to the repository.
