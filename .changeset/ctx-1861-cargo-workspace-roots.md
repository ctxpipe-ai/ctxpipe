---
"@ctxpipe/aws-cdk": patch
---

fix: **Codesearch:** Code intelligence covers more repositories:
- each Cargo workspace root (a large root indexes again without its dependencies);
- each Go module;
- each Maven or Gradle root, also with a Maven wrapper that pins a hash;
- each Dart package;
- Ruby repositories, and PHP repositories that commit their `vendor` folder.

Sometimes an indexer cannot index a part of a repository, for example because a build must download dependencies and the indexers have no network. Then the repository is `complete_with_issues`, and the issue names the gap. A repository on a host that redirects its URL to the URL with `.git` (for example gitlab.com) now clones.
