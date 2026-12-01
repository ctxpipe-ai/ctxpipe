---
"@ctxpipe/aws-cdk": patch
---

fix: C# code intelligence now indexes projects whose target framework list starts with a property that is empty on Linux, for example `$(TargetFrameworks);net10.0`. The index run splits such a list for the run and puts the files back after it. The .NET SDK in the indexer runs sends no telemetry and does no first-run steps. It starts no MSBuild server, reused MSBuild node or compiler server, and no process of an indexer run lives on after it. This keeps the memory of a C# repository with many solutions in the budget.
