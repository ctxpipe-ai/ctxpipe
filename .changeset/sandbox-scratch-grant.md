---
"@ctxpipe/aws-cdk": patch
---

feature: Codesearch indexes C and C++ code again inside the checkout sandbox. A scip-clang job can use `/dev/shm` only for the files that the indexer needs, and codesearch removes each file of the job after the job. scip-clang needs a `compile_commands.json` in the repository. C# code still gets no index in the sandbox, because the build host of scip-dotnet needs a socket.
