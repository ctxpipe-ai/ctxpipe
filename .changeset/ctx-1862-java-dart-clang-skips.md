---
"@ctxpipe/aws-cdk": patch
---

fix: Java code intelligence now runs scip-java in each Maven or Gradle root, also when the build files are in subfolders. Dart code intelligence now indexes each Dart package with a package config of the packages of the repository, with no download. Sometimes an indexer cannot index a repository: C/C++ with no `compile_commands.json`, a Java build that fails or gives no compiler output, or a Dart package that needs its dependencies. This is now a clean skip, and the repository does not show a failure for it. debian-lsp now runs with `--offline`.
