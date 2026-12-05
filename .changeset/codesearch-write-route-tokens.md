---
"@ctxpipe/aws-cdk": patch
---

fix: each codesearch route that changes the data of a repository (index, purge, checkout removal) accepts only the service token of the backend for that operation and that repository. A Workspace token or a read token gets 403. The purge requires a service token bound to the repository. Each repository delete purges the codesearch data while the repository row exists, and a failed purge keeps the row for a retry. The purge removes the search index of each checkout of the repository, revision checkouts too.
