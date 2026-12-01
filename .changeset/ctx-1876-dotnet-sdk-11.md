---
"@ctxpipe/aws-cdk": patch
---

fix: C# code intelligence now indexes projects that target .NET 9, 10 and 11. The codesearch image has the .NET SDK 11 in place of SDK 8, and scip-dotnet 0.2.16. When a repository's `global.json` pins an older SDK, the index run lets that pin roll forward to SDK 11. The run puts the file back after it.
