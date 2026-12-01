---
"@ctxpipe/aws-cdk": patch
---

fix: Java code intelligence now runs scip-java in each Maven or Gradle root, also when the build files are in subfolders. Dart code intelligence now indexes each Dart package with a package config of the packages of the repository, with no download. A repository that a C/C++, Java or Dart indexer cannot index (no `compile_commands.json`, a build that fails, no compiler output, or a Dart package that does not index without its dependencies) is now a clean skip: the repository does not show a failure for it. debian-lsp now runs with `--offline`.
