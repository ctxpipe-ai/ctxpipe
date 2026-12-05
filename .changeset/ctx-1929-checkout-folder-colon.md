---
"@ctxpipe/aws-cdk": patch
---

fix: A Java build no longer fails because of the name of its checkout folder. The folder of a revision checkout was `rev:<sha>`, and Java splits a classpath at each `:`, so a Maven wrapper jar or a module classpath below the checkout did not load. The folder is now `rev-<sha>`. After the upgrade, codesearch indexes the published revision of each repository again within about one hour. Until then, file reads and structural search of a repository can return "not found". Also, a SCIP indexer that skips code that it cannot index now shows the gap: the repository is `complete_with_issues`, not `ready`, and the issue names the cause. For example, a Maven or Gradle build cannot download its plugins or dependencies, because indexers run with no network.
