---
"@ctxpipe/aws-cdk": minor
---

feature!: **Codesearch:** Each SCIP indexer, each `zoekt-index` run and each structural search runs in the checkout sandbox. Each job runs under its own user ID, can read only its own repository, cannot open a network socket, and gets no service settings or credentials. A job past its wall-clock limit ends as a skip with the reason `timeout`. The codesearch container runs as root with only the capabilities that the sandbox needs. A deploy stops the old codesearch task before it starts the new one, so codesearch is down for a short time at each deploy. C# repositories get no code graph for now, because the build host of scip-dotnet needs a socket. Breaking for Docker Compose: the Docker host needs Linux 5.19 or later, with Landlock in the active LSM list (Landlock ABI 2). Else codesearch does not start. The AWS CDK self-host needs no action.
