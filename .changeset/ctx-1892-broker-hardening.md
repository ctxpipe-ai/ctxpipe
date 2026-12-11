---
"@ctxpipe/aws-cdk": patch
---

fix: **Codesearch:** codesearch reads and searches only inside the checkout and outside `.git`, opens no file through a symlink, and uses its own ast-grep config. It runs each git command on an explicit repository, with hooks and fsmonitor off and only the HTTP and HTTPS transports, and puts no search pattern or ID in the command line of a job. It checks each Zoekt shard and each SCIP file before it uses them, with size limits. Each route that changes the data of a repository accepts only the token of the backend for that operation and that repository. A search gives only the files of the repositories that it searched.
