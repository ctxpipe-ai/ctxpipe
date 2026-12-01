---
"@ctxpipe/aws-cdk": patch
---

improvement: The codesearch task runs as root, and its EFS access point keeps the uids of the client. Only the codesearch task role gets EFS root access. This prepares the code indexer sandbox, which gives each indexer run its own uid. The data of earlier releases stays. The Docker self-host docs name the kernel minimum of the sandbox (Linux 5.19 or later with Landlock).
