---
"@ctxpipe/aws-cdk": patch
---

fix: C# code intelligence now indexes a repository that has its solutions and projects only in subfolders. Before, the index run failed for such a repository. Now scip-dotnet runs once for each solution (`.sln`, `.slnx`), and once for each C# or Visual Basic project that no solution in its folder or a folder above lists. A repository with no solution or project file skips C# code intelligence and does not fail.
